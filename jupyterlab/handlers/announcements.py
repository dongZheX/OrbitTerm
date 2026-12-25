"""Announcements handler for JupyterLab."""

# Copyright (c) Jupyter Development Team.
# Distributed under the terms of the Modified BSD License.

from __future__ import annotations

import abc
import hashlib
import json
import os
import re
import subprocess
import time
import xml.etree.ElementTree as ET
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING

from jupyter_server.base.handlers import APIHandler
from jupyterlab_server.translation_utils import translator
from packaging.version import InvalidVersion, Version, parse
from tornado import httpclient, web

from jupyterlab._version import __version__

if TYPE_CHECKING:
    import logging

ISO8601_FORMAT = "%Y-%m-%dT%H:%M:%S%z"
_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_RAW_REPO = os.environ.get("ORBITTERM_REPO", "dongZheX/OrbitTerm").strip()
ORBITTERM_REPO = _RAW_REPO if _REPO_RE.match(_RAW_REPO) else "dongZheX/OrbitTerm"
ORBITTERM_CURRENT_VERSION = "0.10.0"
ORBITTERM_LATEST_RELEASE_API_URL = (
    f"https://api.github.com/repos/{ORBITTERM_REPO}/releases/latest"
)
ORBITTERM_RELEASE_URL = f"https://github.com/{ORBITTERM_REPO}/releases/tag/"
ORBITTERM_RELEASES_ATOM_URL = f"https://github.com/{ORBITTERM_REPO}/releases.atom"
_UPDATE_CACHE_TTL_SEC = 900.0
_LATEST_RELEASE_CACHE: dict[str, tuple[float, str, str] | None] = {"entry": None}
NotificationLink = tuple[str, str] | tuple[()] | None
JSONValue = str | int | float | bool | None | list["JSONValue"] | dict[str, "JSONValue"]
UpdateCheckResult = str | tuple[str, tuple[str, str]] | None


def _parse_orbitterm_version(raw: str) -> Version | None:
    """Parse tags like `v0.9.0-orbitterm` or `0.10.0` into a PEP 440 Version."""
    cleaned = raw.strip()
    if cleaned.lower().startswith("v"):
        cleaned = cleaned[1:]
    if cleaned.lower().endswith("-orbitterm"):
        cleaned = cleaned[: -len("-orbitterm")]
    try:
        return parse(cleaned)
    except InvalidVersion:
        return None


def _resolve_current_orbitterm_version(passed_version: str) -> str:
    """Determine the active OrbitTerm release version for comparison."""
    env_ver = os.environ.get("ORBITTERM_VERSION", "").strip()
    if env_ver and _parse_orbitterm_version(env_ver) is not None:
        return env_ver
    # Respect explicit non-JupyterLab versions (e.g. unit tests passing "0.8.0").
    parsed_passed = _parse_orbitterm_version(passed_version)
    if (
        "-orbitterm" in passed_version.lower()
        or (parsed_passed is not None and parsed_passed.major < 4)
    ):
        return passed_version
    for candidate in (Path.cwd(), Path(__file__).resolve().parents[2]):
        if not (candidate / ".git").exists():
            continue
        try:
            proc = subprocess.run(
                ["git", "describe", "--tags", "--abbrev=0", "--match", "v*-orbitterm"],
                cwd=str(candidate),
                capture_output=True,
                text=True,
                timeout=2,
                check=False,
            )
            tag = proc.stdout.strip()
            if proc.returncode == 0 and _parse_orbitterm_version(tag) is not None:
                return tag
        except Exception:
            continue
    return ORBITTERM_CURRENT_VERSION


def format_datetime(dt_str: str) -> float:
    return datetime.fromisoformat(dt_str).timestamp() * 1000


@dataclass(frozen=True)
class Notification:
    """Notification

    Attributes:
        createdAt: Creation date
        message: Notification message
        modifiedAt: Modification date
        type: Notification type — ["default", "error", "info", "success", "warning"]
        link: Notification link button as a tuple (label, URL)
        options: Notification options
    """

    createdAt: float  # noqa
    message: str
    modifiedAt: float  # noqa
    type: str = "default"
    link: NotificationLink = ()
    options: dict[str, JSONValue] = field(default_factory=dict)


class CheckForUpdateABC(abc.ABC):
    """Abstract class to check for update.

    Args:
        version: Current JupyterLab version

    Attributes:
        version - str: Current JupyterLab version
        logger - logging.Logger: Server logger
    """

    logger: logging.Logger

    def __init__(self, version: str) -> None:
        self.version = version

    @abc.abstractmethod
    async def __call__(self) -> UpdateCheckResult:
        """Get the notification message if a new version is available.

        Returns:
            None if there is not update.
            or the notification message
            or the notification message and a tuple(label, URL link) for the user to get more information
        """
        msg = "CheckForUpdateABC.__call__ is not implemented"
        raise NotImplementedError(msg)


class CheckForUpdate(CheckForUpdateABC):
    """Default class to check for update.

    Args:
        version: Current JupyterLab version

    Attributes:
        version - str: Current JupyterLab version
        logger - logging.Logger: Server logger
    """

    async def _fetch_latest_release(self) -> tuple[str, str] | None:
        now = time.monotonic()
        cached = _LATEST_RELEASE_CACHE["entry"]
        if cached is not None and now - cached[0] < _UPDATE_CACHE_TTL_SEC:
            return (cached[1], cached[2])

        http_client = httpclient.AsyncHTTPClient()
        try:
            response = await http_client.fetch(
                ORBITTERM_LATEST_RELEASE_API_URL,
                headers={
                    "Accept": "application/vnd.github+json",
                    "User-Agent": "OrbitTerm-UpdateCheck",
                },
                request_timeout=5.0,
            )
            data = json.loads(response.body)
            tag_name = str(data.get("tag_name") or "").strip()
            html_url = str(data.get("html_url") or "").strip()
            if not tag_name:
                return None
            if not html_url.startswith("https://github.com/"):
                html_url = f"{ORBITTERM_RELEASE_URL}{tag_name}"
            _LATEST_RELEASE_CACHE["entry"] = (now, tag_name, html_url)
            return (tag_name, html_url)
        except Exception as e:
            self.logger.debug("Failed to get latest OrbitTerm release", exc_info=e)
            return None

    async def __call__(self) -> tuple[str, tuple[str, str]] | None:
        """Return a notification when a newer OrbitTerm release is published."""
        latest = await self._fetch_latest_release()
        if latest is None:
            return None
        latest_tag, release_url = latest
        current_raw = _resolve_current_orbitterm_version(self.version)
        current_ver = _parse_orbitterm_version(current_raw)
        latest_ver = _parse_orbitterm_version(latest_tag)
        if current_ver is None or latest_ver is None:
            return None
        if current_ver < latest_ver:
            trans = translator.load("jupyterlab")
            display_current = (
                current_raw if current_raw.startswith("v") else f"v{current_raw}"
            )
            return (
                trans.gettext(
                    f"OrbitTerm {latest_tag} is available (current: {display_current})."
                ),
                (trans.gettext("View release…"), release_url),
            )
        return None


class NeverCheckForUpdate(CheckForUpdateABC):
    """Check update version that does nothing.

    This is provided for administrators that want to
    turn off requesting external resources.

    Args:
        version: Current JupyterLab version

    Attributes:
        version - str: Current JupyterLab version
        logger - logging.Logger: Server logger
    """

    async def __call__(self) -> None:
        """Get the notification message if a new version is available.

        Returns:
            None if there is no update.
            or the notification message
            or the notification message and a tuple(label, URL link) for the user to get more information
        """
        return None


class CheckForUpdateHandler(APIHandler):
    """Check for Updates API handler.

    Args:
        update_check: The class checking for a new version
    """

    def initialize(
        self,
        update_checker: CheckForUpdateABC | None = None,
    ) -> None:
        super().initialize()
        self.update_checker: CheckForUpdateABC = (
            NeverCheckForUpdate(__version__) if update_checker is None else update_checker
        )
        self.update_checker.logger = self.log

    @web.authenticated
    async def get(self):
        """Check for updates.
        Response:
            {
                "notification": Optional[Notification]
            }
        """
        notification = None
        out = await self.update_checker()
        if out:
            message, link = (out, ()) if isinstance(out, str) else out
            now = datetime.now(tz=UTC).timestamp() * 1000.0
            hash_ = hashlib.sha1(message.encode()).hexdigest()  # noqa: S324
            notification = Notification(
                message=message,
                createdAt=now,
                modifiedAt=now,
                type="info",
                link=link,
                options={"data": {"id": hash_, "tags": ["update"]}},
            )

        self.set_status(200)
        self.finish(
            json.dumps({"notification": None if notification is None else asdict(notification)})
        )


class NewsHandler(APIHandler):
    """News API handler.

    Args:
        news_url: The Atom feed to fetch for news
    """

    def initialize(
        self,
        news_url: str | None = None,
    ) -> None:
        super().initialize()
        self.news_url = news_url

    @web.authenticated
    async def get(self) -> None:
        """Get the news.

        Response:
            {
                "news": List[Notification]
            }
        """
        news: list[Notification] = []

        http_client = httpclient.AsyncHTTPClient()

        if self.news_url is not None:
            trans = translator.load("jupyterlab")

            # Those registrations are global, naming them to reduce chance of clashes
            xml_namespaces = {"atom": "http://www.w3.org/2005/Atom"}
            for key, spec in xml_namespaces.items():
                ET.register_namespace(key, spec)

            try:
                response = await http_client.fetch(
                    self.news_url,
                    headers={"Content-Type": "application/atom+xml"},
                )
                tree = ET.fromstring(response.body)  # noqa S314

                def build_entry(node: ET.Element) -> Notification:
                    def get_xml_text(attr: str, default: str | None = None) -> str:
                        node_item = node.find(f"atom:{attr}", xml_namespaces)
                        if node_item is not None and node_item.text is not None:
                            return node_item.text
                        elif default is not None:
                            return default
                        else:
                            error_m = (
                                f"atom feed entry does not contain a required attribute: {attr}"
                            )
                            raise KeyError(error_m)

                    entry_title = get_xml_text("title")
                    entry_id = get_xml_text("id")
                    entry_updated = get_xml_text("updated")
                    entry_published = get_xml_text("published", entry_updated)
                    entry_summary = get_xml_text("summary", default="")
                    links = node.findall("atom:link", xml_namespaces)
                    link_node: ET.Element | None
                    if len(links) > 1:
                        alternate = [elem for elem in links if elem.get("rel") == "alternate"]
                        link_node = alternate[0] if alternate else links[0]
                    else:
                        link_node = links[0] if len(links) == 1 else None
                    entry_link = link_node.get("href") if link_node is not None else None

                    message = f"{entry_title}\n{entry_summary}" if entry_summary else entry_title
                    modified_at = format_datetime(entry_updated)
                    created_at = format_datetime(entry_published)
                    notification = Notification(
                        message=message,
                        createdAt=created_at,
                        modifiedAt=modified_at,
                        type="info",
                        link=None
                        if entry_link is None
                        else (
                            trans.__("Open full post"),
                            entry_link,
                        ),
                        options={
                            "data": {
                                "id": entry_id,
                                "tags": ["news"],
                            }
                        },
                    )
                    return notification

                entries = map(build_entry, tree.findall("atom:entry", xml_namespaces))
                news.extend(entries)
            except Exception as e:
                self.log.debug(
                    f"Failed to get announcements from Atom feed: {self.news_url}",
                    exc_info=e,
                )

        self.set_status(200)
        self.finish(json.dumps({"news": list(map(asdict, news))}))


news_handler_path = r"/lab/api/news"
check_update_handler_path = r"/lab/api/update"
