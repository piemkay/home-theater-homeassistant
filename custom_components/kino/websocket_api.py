"""
WebSocket commands backing the custom card and the admin panel (FR-102).

The card never talks to Jellyfin directly — it asks Home Assistant, which
holds the credentials. That keeps FR-42a honest and means the card works
unchanged whether Jellyfin is reachable from the browser or not.

Panel commands are all `require_admin`: the second user never sees the panel
and cannot reach its commands either (FR-101).
"""

from __future__ import annotations

import logging
from collections.abc import Mapping
from typing import Any

import voluptuous as vol
from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import area_registry as ar
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er

from .config_store import ConfigNotFoundError, ConfigStore
from .const import DOMAIN
from .core.model import ControlClass
from .core.schema import KNOWN_DRIVERS, ConfigErrors, validate
from .demo.websocket import register_demo_commands
from .devices import DRIVERS
from .devices.zidoo import ZidooDriver
from .http import async_get_signer
from .media.base import (
    Category,
    MediaBackendError,
    MediaQuery,
    SortOrder,
)

_LOGGER = logging.getLogger(__name__)


def _runtimes(hass: HomeAssistant) -> list[Any]:
    return list(hass.data.get(DOMAIN, {}).values())


def _first_media(hass: HomeAssistant) -> Any:
    for runtime in _runtimes(hass):
        if runtime.media is not None:
            return runtime.media
    return None


def _first_coordinator(hass: HomeAssistant) -> Any:
    for runtime in _runtimes(hass):
        return runtime.coordinator
    return None


@callback
def async_register_websocket_api(hass: HomeAssistant) -> None:
    if hass.data.setdefault(f"{DOMAIN}_ws", False):
        return
    hass.data[f"{DOMAIN}_ws"] = True
    websocket_api.async_register_command(hass, ws_search)
    websocket_api.async_register_command(hass, ws_item)
    websocket_api.async_register_command(hass, ws_similar)
    websocket_api.async_register_command(hass, ws_seasons)
    websocket_api.async_register_command(hass, ws_episodes)
    websocket_api.async_register_command(hass, ws_adjacent_episode)
    websocket_api.async_register_command(hass, ws_resume)
    websocket_api.async_register_command(hass, ws_facets)
    websocket_api.async_register_command(hass, ws_facet_counts)
    websocket_api.async_register_command(hass, ws_persons)
    websocket_api.async_register_command(hass, ws_favorite)
    websocket_api.async_register_command(hass, ws_watched)
    websocket_api.async_register_command(hass, ws_refresh)
    websocket_api.async_register_command(hass, ws_state)
    websocket_api.async_register_command(hass, ws_activate)
    websocket_api.async_register_command(hass, ws_sound_profile_set)
    websocket_api.async_register_command(hass, ws_dry_run)
    websocket_api.async_register_command(hass, ws_restore_device)
    websocket_api.async_register_command(hass, ws_dismiss_drift)
    websocket_api.async_register_command(hass, ws_transition_log)
    websocket_api.async_register_command(hass, ws_config_get)
    websocket_api.async_register_command(hass, ws_config_save)
    websocket_api.async_register_command(hass, ws_config_validate)
    websocket_api.async_register_command(hass, ws_device_board)
    websocket_api.async_register_command(hass, ws_device_test)
    websocket_api.async_register_command(hass, ws_durations_reset)
    register_demo_commands(hass)


#: One schema for everything that speaks in filters — search and the
#: facet-count preview take exactly the same query.
_QUERY_SCHEMA = {
    vol.Optional("category", default="movies"): str,
    vol.Optional("search"): vol.Any(str, None),
    vol.Optional("genres", default=[]): [str],
    vol.Optional("countries", default=[]): [str],
    vol.Optional("person_ids", default=[]): [str],
    vol.Optional("audio_langs", default=[]): [str],
    vol.Optional("subtitle_langs", default=[]): [str],
    vol.Optional("year_from"): vol.Any(int, None),
    vol.Optional("year_to"): vol.Any(int, None),
    #: Runtime window in whole minutes. Bounded well above any feature film
    #: so a stray value cannot ask the scan for nonsense.
    vol.Optional("runtime_from"): vol.Any(vol.All(int, vol.Range(0, 1000)), None),
    vol.Optional("runtime_to"): vol.Any(vol.All(int, vol.Range(0, 1000)), None),
    vol.Optional("only_4k", default=False): bool,
    vol.Optional("only_hd", default=False): bool,
    vol.Optional("only_sd", default=False): bool,
    vol.Optional("only_3d", default=False): bool,
    vol.Optional("only_unwatched", default=False): bool,
    vol.Optional("only_watched", default=False): bool,
    vol.Optional("only_resumable", default=False): bool,
    vol.Optional("only_favorites", default=False): bool,
    vol.Optional("ratings", default=[]): [str],
    vol.Optional("min_rating"): vol.Any(vol.Coerce(float), None),
    vol.Optional("min_critic"): vol.Any(vol.Coerce(float), None),
    vol.Optional("sort", default="added"): str,
    vol.Optional("sort_dir"): vol.Any(vol.In(["asc", "desc"]), None),
    vol.Optional("limit", default=60): vol.All(int, vol.Range(1, 200)),
    vol.Optional("offset", default=0): vol.All(int, vol.Range(min=0)),
}


def _query_from_msg(msg: Mapping[str, Any]) -> MediaQuery:
    """Translate one validated message into a :class:`MediaQuery`."""
    return MediaQuery(
        category=Category(msg["category"]),
        search=msg.get("search") or None,
        genres=tuple(msg["genres"]),
        countries=tuple(msg["countries"]),
        person_ids=tuple(msg["person_ids"]),
        audio_langs=tuple(msg["audio_langs"]),
        subtitle_langs=tuple(msg["subtitle_langs"]),
        year_from=msg.get("year_from"),
        year_to=msg.get("year_to"),
        runtime_from=msg.get("runtime_from"),
        runtime_to=msg.get("runtime_to"),
        only_4k=msg["only_4k"],
        only_hd=msg["only_hd"],
        only_sd=msg["only_sd"],
        only_3d=msg["only_3d"],
        only_unwatched=msg["only_unwatched"],
        only_watched=msg["only_watched"],
        only_resumable=msg["only_resumable"],
        only_favorites=msg["only_favorites"],
        ratings=tuple(msg["ratings"]),
        min_rating=msg.get("min_rating"),
        min_critic=msg.get("min_critic"),
        sort=SortOrder(msg["sort"]),
        sort_dir=msg.get("sort_dir"),
        limit=msg["limit"],
        offset=msg["offset"],
    )


@websocket_api.websocket_command(
    {vol.Required("type"): "kino/library/search", **_QUERY_SCHEMA}
)
@websocket_api.async_response
async def ws_search(hass, connection, msg) -> None:
    media = _first_media(hass)
    if media is None:
        connection.send_error(msg["id"], "no_media", "Keine Bibliothek verbunden.")
        return
    try:
        query = _query_from_msg(msg)
    except ValueError as err:
        connection.send_error(msg["id"], "bad_query", str(err))
        return

    try:
        page = await media.search(query)
    except MediaBackendError as err:
        # Never a blank grid: the card gets a message it can show (FR-45).
        connection.send_error(msg["id"], "library_error", str(err))
        return

    connection.send_result(
        msg["id"],
        {
            "items": [item.as_dict() for item in page.items],
            "total": page.total,
            "offset": page.offset,
            "hasMore": page.has_more,
        },
    )


@websocket_api.websocket_command(
    {vol.Required("type"): "kino/library/facet_counts", **_QUERY_SCHEMA}
)
@websocket_api.async_response
async def ws_facet_counts(hass, connection, msg) -> None:
    """Per filter value: the result count after tapping that chip."""
    media = _first_media(hass)
    if media is None:
        connection.send_error(msg["id"], "no_media", "Keine Bibliothek verbunden.")
        return
    try:
        query = _query_from_msg(msg)
    except ValueError as err:
        connection.send_error(msg["id"], "bad_query", str(err))
        return
    try:
        counts = await media.facet_counts(query)
    except MediaBackendError as err:
        connection.send_error(msg["id"], "library_error", str(err))
        return
    connection.send_result(msg["id"], counts)


@websocket_api.websocket_command(
    {vol.Required("type"): "kino/library/item", vol.Required("item_id"): str}
)
@websocket_api.async_response
async def ws_item(hass, connection, msg) -> None:
    media = _first_media(hass)
    if media is None:
        connection.send_error(msg["id"], "no_media", "Keine Bibliothek verbunden.")
        return
    try:
        item = await media.item(msg["item_id"])
    except MediaBackendError as err:
        connection.send_error(msg["id"], "library_error", str(err))
        return
    connection.send_result(msg["id"], item.as_dict() if item else None)


@websocket_api.websocket_command(
    {
        vol.Required("type"): "kino/library/similar",
        vol.Required("item_id"): str,
        vol.Optional("limit", default=12): vol.All(int, vol.Range(1, 50)),
    }
)
@websocket_api.async_response
async def ws_similar(hass, connection, msg) -> None:
    """Serve the detail sheet's "Mehr wie dieser Titel" row."""
    media = _first_media(hass)
    if media is None:
        connection.send_error(msg["id"], "no_media", "Keine Bibliothek verbunden.")
        return
    try:
        items = await media.similar(msg["item_id"], msg["limit"])
    except MediaBackendError as err:
        connection.send_error(msg["id"], "library_error", str(err))
        return
    connection.send_result(msg["id"], {"items": [item.as_dict() for item in items]})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "kino/library/seasons",
        vol.Required("series_id"): str,
    }
)
@websocket_api.async_response
async def ws_seasons(hass, connection, msg) -> None:
    """Return the season strip of the series drill-down (F2)."""
    media = _first_media(hass)
    if media is None:
        connection.send_error(msg["id"], "no_media", "Keine Bibliothek verbunden.")
        return
    try:
        items = await media.seasons(msg["series_id"])
    except MediaBackendError as err:
        connection.send_error(msg["id"], "library_error", str(err))
        return
    connection.send_result(msg["id"], {"items": [item.as_dict() for item in items]})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "kino/library/episodes",
        vol.Required("series_id"): str,
        vol.Optional("season_id"): vol.Any(str, None),
    }
)
@websocket_api.async_response
async def ws_episodes(hass, connection, msg) -> None:
    """Return the episode list of one season (F2)."""
    media = _first_media(hass)
    if media is None:
        connection.send_error(msg["id"], "no_media", "Keine Bibliothek verbunden.")
        return
    try:
        items = await media.episodes(msg["series_id"], msg.get("season_id"))
    except MediaBackendError as err:
        connection.send_error(msg["id"], "library_error", str(err))
        return
    connection.send_result(msg["id"], {"items": [item.as_dict() for item in items]})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "kino/library/adjacent_episode",
        vol.Required("item_id"): str,
        vol.Required("direction"): vol.In(["next", "prev"]),
    }
)
@websocket_api.async_response
async def ws_adjacent_episode(hass, connection, msg) -> None:
    """Return the episode before or after this one, across seasons (FR-50b).

    The playback view's ⏮/⏭ for a series: resolve the neighbour from the
    series' own episode order rather than the player, which has no playlist.
    """
    media = _first_media(hass)
    if media is None:
        connection.send_error(msg["id"], "no_media", "Keine Bibliothek verbunden.")
        return
    try:
        current = await media.item(msg["item_id"])
        if current is None or current.kind != "episode" or not current.series_id:
            connection.send_result(msg["id"], {"item": None})
            return
        episodes = await media.episodes(current.series_id)
    except MediaBackendError as err:
        connection.send_error(msg["id"], "library_error", str(err))
        return
    ids = [episode.id for episode in episodes]
    try:
        index = ids.index(current.id)
    except ValueError:
        connection.send_result(msg["id"], {"item": None})
        return
    neighbour = index + (1 if msg["direction"] == "next" else -1)
    item = episodes[neighbour] if 0 <= neighbour < len(episodes) else None
    connection.send_result(msg["id"], {"item": item.as_dict() if item else None})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "kino/library/resume",
        vol.Optional("limit", default=12): vol.All(int, vol.Range(1, 50)),
    }
)
@websocket_api.async_response
async def ws_resume(hass, connection, msg) -> None:
    media = _first_media(hass)
    if media is None:
        connection.send_result(msg["id"], {"items": []})
        return
    try:
        items = await media.resume(msg["limit"])
    except MediaBackendError as err:
        connection.send_error(msg["id"], "library_error", str(err))
        return
    connection.send_result(msg["id"], {"items": [item.as_dict() for item in items]})


@websocket_api.websocket_command({vol.Required("type"): "kino/library/facets"})
@websocket_api.async_response
async def ws_facets(hass, connection, msg) -> None:
    media = _first_media(hass)
    if media is None:
        connection.send_result(msg["id"], {"genres": [], "countries": []})
        return
    try:
        facets = await media.facets()
    except MediaBackendError as err:
        connection.send_error(msg["id"], "library_error", str(err))
        return
    connection.send_result(
        msg["id"],
        {
            "genres": list(facets.genres),
            "countries": list(facets.countries),
            "ratings": list(facets.ratings),
            "audioLanguages": list(facets.audio_languages),
            "subtitleLanguages": list(facets.subtitle_languages),
            "yearMin": facets.year_min,
            "yearMax": facets.year_max,
            "runtimeMin": facets.runtime_min,
            "runtimeMax": facets.runtime_max,
        },
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): "kino/library/persons",
        vol.Required("query"): str,
        vol.Optional("limit", default=20): vol.All(int, vol.Range(1, 50)),
    }
)
@websocket_api.async_response
async def ws_persons(hass, connection, msg) -> None:
    """Name matches for the filter sheet's cast-and-crew field.

    Only people the catalogue actually credits are offered, so a chosen name
    can never come back empty-handed.
    """
    media = _first_media(hass)
    if media is None:
        connection.send_result(msg["id"], {"items": []})
        return
    try:
        people = await media.persons(msg["query"], msg["limit"])
    except MediaBackendError as err:
        connection.send_error(msg["id"], "library_error", str(err))
        return
    connection.send_result(
        msg["id"], {"items": [person.as_dict() for person in people]}
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): "kino/library/favorite",
        vol.Required("item_id"): str,
        vol.Required("favorite"): bool,
    }
)
@websocket_api.async_response
async def ws_favorite(hass, connection, msg) -> None:
    """Write a favourite back to the catalogue — a household action, like play."""
    media = _first_media(hass)
    if media is None:
        connection.send_error(msg["id"], "no_media", "Keine Bibliothek verbunden.")
        return
    try:
        await media.set_favorite(msg["item_id"], msg["favorite"])
    except MediaBackendError as err:
        connection.send_error(msg["id"], "library_error", str(err))
        return
    connection.send_result(msg["id"], {"ok": True, "favorite": msg["favorite"]})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "kino/library/watched",
        vol.Required("item_id"): str,
        vol.Required("watched"): bool,
    }
)
@websocket_api.async_response
async def ws_watched(hass, connection, msg) -> None:
    """Mark a film, an episode or a whole season as watched, or undo that."""
    media = _first_media(hass)
    if media is None:
        connection.send_error(msg["id"], "no_media", "Keine Bibliothek verbunden.")
        return
    try:
        await media.set_watched(msg["item_id"], msg["watched"])
    except MediaBackendError as err:
        connection.send_error(msg["id"], "library_error", str(err))
        return
    connection.send_result(msg["id"], {"ok": True, "watched": msg["watched"]})


@websocket_api.websocket_command({vol.Required("type"): "kino/library/refresh"})
@websocket_api.async_response
async def ws_refresh(hass, connection, msg) -> None:
    """FR-44/FR-75a: the second user's retry after a NAS spin-up."""
    media = _first_media(hass)
    if media is None:
        connection.send_error(msg["id"], "no_media", "Keine Bibliothek verbunden.")
        return
    try:
        await media.refresh()
    except MediaBackendError as err:
        connection.send_error(msg["id"], "library_error", str(err))
        return
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.websocket_command({vol.Required("type"): "kino/state"})
@websocket_api.async_response
async def ws_state(hass, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_ready", "Kino ist nicht bereit.")
        return
    connection.send_result(msg["id"], _state_payload(hass, coordinator))


def _own_entities(hass: HomeAssistant, coordinator) -> dict[str, str]:
    """Resolve Kino's own entity IDs, by unique ID rather than by guessing.

    The card needs to call services on the player and read the volume, and
    "the media_player whose entity_id contains kino" is not that entity — in
    this house it matched a media-player *group*, whose `volume_down` walked
    into its own members and failed. The registry knows exactly which entity
    this integration created, so the card is told rather than left to guess.
    """
    registry = er.async_get(hass)
    entry_id = coordinator.entry.entry_id
    wanted: dict[str, tuple[str, str]] = {
        "player": ("media_player", "player"),
        "volume": ("number", "volume"),
        "activity": ("select", "activity"),
        "soundProfile": ("select", "sound_profile"),
        "status": ("sensor", "status"),
        "progress": ("sensor", "progress"),
    }
    for key, driver in coordinator.engine.drivers.items():
        if isinstance(driver, ZidooDriver):
            wanted["audioTrack"] = ("select", f"{key}_audio")
            wanted["subtitleTrack"] = ("select", f"{key}_subtitle")
            break

    resolved: dict[str, str] = {}
    for name, (domain, suffix) in wanted.items():
        entity_id = registry.async_get_entity_id(domain, DOMAIN, f"{entry_id}_{suffix}")
        if entity_id:
            resolved[name] = entity_id
    return resolved


def _sound_controls(coordinator) -> dict[str, str]:
    """Entities the playback view drives directly (preset, upmixer, dim).

    They belong to the processor, not to Kino, so the card is told which ones
    they are instead of pattern-matching entity IDs. `dim` is the Trinnov's
    own -20 dB switch — an audio feature, nothing to do with the lights.
    """
    key = coordinator.config.volume_device
    driver = coordinator.engine.drivers.get(key) if key else None
    entities = dict(driver.spec.entities) if driver else {}
    return {
        role: entities[role]
        for role in ("preset", "upmixer", "dim")
        if entities.get(role)
    }


#: What an area is allowed to contribute on its own. Deliberately narrow:
#: a cinema's area also holds the projector's buttons and the remote's own
#: diagnostics, and none of that belongs on a light card.
_AREA_LIGHT_DOMAINS = ("scene", "light")


def _resolve_area(hass: HomeAssistant, area: str | None) -> str | None:
    """Accept an area ID or the name a human would type."""
    if not area:
        return None
    registry = ar.async_get(hass)
    if registry.async_get_area(area) is not None:
        return area
    found = registry.async_get_area_by_name(area)
    return found.id if found is not None else None


def _is_room_entity(entry) -> bool:
    """Report whether this is something somebody would reach for in the room.

    Not what an integration exposes about itself. Home Assistant already
    says so three ways — hidden, disabled, or filed as configuration or
    diagnostics — and a remote control's own button backlight is exactly the
    third. One predicate, because the card and the editor's preview of it
    must agree: a row the editor offers that the card then refuses is an
    inert switch and a count that lies.
    """
    return (
        entry.disabled_by is None
        and entry.hidden_by is None
        and entry.entity_category is None
    )


def _area_of(entry, devices) -> str | None:
    """Return the area an entity sits in, directly or through its device."""
    if entry.area_id is not None:
        return entry.area_id
    if entry.device_id is None:
        return None
    device = devices.async_get(entry.device_id)
    return device.area_id if device is not None else None


def _area_entities(hass: HomeAssistant, area_id: str) -> list[str]:
    """Every light and scene the area holds, from the live registry."""
    entities = er.async_get(hass)
    devices = dr.async_get(hass)
    return [
        entry.entity_id
        for entry in entities.entities.values()
        if entry.domain in _AREA_LIGHT_DOMAINS
        and _is_room_entity(entry)
        and _area_of(entry, devices) == area_id
    ]


def _light_controls(hass: HomeAssistant, coordinator) -> list[dict[str, Any]]:
    """Build what the light card offers, area and hand-written config combined.

    Everything about *which* control wins and in what order lives in
    :meth:`LightPanel.resolve`, which has no Home Assistant in it and is
    tested on its own. All that happens here is reading the registry.
    """
    panel = coordinator.config.lights
    area_id = _resolve_area(hass, panel.area)
    discovered = (
        [
            (entity_id, _display_name(hass, entity_id))
            for entity_id in _area_entities(hass, area_id)
        ]
        if area_id is not None
        else []
    )
    return [
        {
            "entity": control.entity,
            "name": control.name,
            "icon": control.icon,
            "momentary": control.momentary,
        }
        for control in panel.resolve(discovered)
    ]


def _display_name(hass: HomeAssistant, entity_id: str) -> str:
    state = hass.states.get(entity_id)
    if state is not None:
        return str(state.attributes.get("friendly_name") or entity_id)
    return entity_id


def _state_payload(hass: HomeAssistant, coordinator) -> dict[str, Any]:
    snapshot = coordinator.engine.snapshot()
    config = coordinator.config
    progress = snapshot.progress
    return {
        "state": snapshot.state.value,
        "activity": snapshot.activity,
        "targetActivity": snapshot.target_activity,
        "statusText": snapshot.status_text(),
        "degraded": snapshot.degraded,
        "activities": [
            {
                "key": key,
                "name": activity.name,
                "icon": activity.icon,
                "controlClass": activity.control_class.value,
                "media": activity.media,
                "handoffText": activity.handoff_text,
                "devices": sorted(d for d in activity.devices if activity.requires(d)),
            }
            for key, activity in config.activities.items()
        ],
        "devices": [
            {
                "key": key,
                "name": spec.name,
                "health": (
                    health.value
                    if (health := snapshot.device_health.get(key)) is not None
                    else "unknown"
                ),
            }
            for key, spec in config.devices.items()
        ],
        "drift": [
            {
                "device": f.device,
                "classification": f.classification.value,
                "detail": f.detail,
                "restorable": f.restorable,
            }
            for f in snapshot.drift
        ],
        "progress": None
        if progress is None
        else {
            "percent": progress.percent,
            "etaSeconds": round(progress.eta_seconds),
            "bottleneck": progress.bottleneck,
            "bottleneckDevice": progress.bottleneck_device,
            # Every device the plan touches — stops included — so the card
            # chips the whole union, not just the target's devices (F6).
            "devices": [key for key in config.devices if key in progress.device_health],
        },
        "volume": {
            "device": config.volume_device,
            "minDb": config.volume_min_db,
            "maxDb": coordinator.effective_max_db,
            "globalMaxDb": config.volume_max_db,
            "stepDb": config.volume_step_db,
        },
        "soundProfiles": [
            {
                "key": key,
                "name": profile.name,
                "icon": profile.icon,
                "preset": profile.preset,
                "upmixer": profile.upmixer,
                "volume": profile.volume,
                "maxDb": profile.max_db,
                "sticky": profile.sticky,
            }
            for key, profile in config.sound_profiles.items()
        ],
        "activeSoundProfile": snapshot.active_sound_profile,
        # The manual light row (FR-36a). Names and states are read from Home
        # Assistant by the card itself; the config only says which entities
        # it may offer, in which order, and where the row belongs.
        "lights": {
            "title": config.lights.title,
            "position": config.lights.position.value,
            "controls": _light_controls(hass, coordinator),
        },
        "offActivity": config.off_activity,
        "entities": _own_entities(hass, coordinator),
        "controls": _sound_controls(coordinator),
        # The catalogue entry behind the open file, so the playback view can
        # ask for a 16:9 backdrop rather than crop a portrait poster.
        "nowPlaying": coordinator.playing_item,
        # The title queued to play once the room is ready (F5).
        "pendingItem": coordinator.pending_item,
        # Demo mode, kept light: the running showcase (or None) plus the two
        # numbers the capture controls need. The dataset itself is fetched by
        # `kino/demo/data`, not carried on every two-second poll.
        "demo": {
            "running": coordinator.demo.state(),
            "leadInSeconds": coordinator.demo_store.settings.lead_in_seconds,
            "retroCaptureSeconds": (
                coordinator.demo_store.settings.retro_capture_seconds
            ),
            "clipCount": len(coordinator.demo_store.clips),
            "showcaseCount": len(coordinator.demo_store.showcases),
        },
        # One signature covers every poster until it expires, so the browser
        # can cache images by URL (see http.py).
        "artworkSignature": async_get_signer(hass).signature(),
    }


@websocket_api.websocket_command(
    {vol.Required("type"): "kino/activate", vol.Required("activity"): str}
)
@websocket_api.async_response
async def ws_activate(hass, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_ready", "Kino ist nicht bereit.")
        return
    try:
        await coordinator.async_activate(msg["activity"])
    except KeyError as err:
        connection.send_error(msg["id"], "unknown_activity", str(err))
        return
    await coordinator.async_apply_light_scene(msg["activity"])
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.websocket_command(
    {vol.Required("type"): "kino/sound_profile/set", vol.Required("profile"): str}
)
@websocket_api.async_response
async def ws_sound_profile_set(hass, connection, msg) -> None:
    """Apply (or pre-arm when off) a configured sound profile."""
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_ready", "Kino ist nicht bereit.")
        return
    try:
        await coordinator.async_select_sound_profile(msg["profile"])
    except KeyError as err:
        connection.send_error(msg["id"], "unknown_profile", str(err))
        return
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.websocket_command(
    {vol.Required("type"): "kino/dry_run", vol.Required("activity"): str}
)
@websocket_api.async_response
async def ws_dry_run(hass, connection, msg) -> None:
    """FR-121: show the delta without executing it."""
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_ready", "Kino ist nicht bereit.")
        return
    try:
        plan = await coordinator.engine.dry_run(msg["activity"])
    except KeyError as err:
        connection.send_error(msg["id"], "unknown_activity", str(err))
        return
    connection.send_result(
        msg["id"],
        {
            "summary": plan.describe(),
            "actions": [
                {
                    "device": a.device,
                    "kind": a.kind.value,
                    "settings": dict(a.settings),
                    "reason": a.reason,
                }
                for a in plan.actions
            ],
        },
    )


@websocket_api.websocket_command(
    {vol.Required("type"): "kino/restore_device", vol.Required("device"): str}
)
@websocket_api.async_response
async def ws_restore_device(hass, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_ready", "Kino ist nicht bereit.")
        return
    try:
        await coordinator.engine.restore_device(msg["device"])
    except (KeyError, ValueError) as err:
        connection.send_error(msg["id"], "unknown_device", str(err))
        return
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.websocket_command(
    {vol.Required("type"): "kino/dismiss_drift", vol.Required("device"): str}
)
@websocket_api.async_response
async def ws_dismiss_drift(hass, connection, msg) -> None:
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_ready", "Kino ist nicht bereit.")
        return
    coordinator.engine.dismiss_drift(msg["device"])
    connection.send_result(msg["id"], {"ok": True})


@websocket_api.websocket_command({vol.Required("type"): "kino/transition_log"})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_transition_log(hass, connection, msg) -> None:
    """FR-122/FR-123: diagnostics, admin only."""
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_ready", "Kino ist nicht bereit.")
        return
    connection.send_result(
        msg["id"],
        {
            "transitions": coordinator.engine.transition_log,
            "durations": coordinator.estimator.report(),
        },
    )


# --------------------------------------------------------------------------
# Admin panel (FR-110 .. FR-134)
# --------------------------------------------------------------------------


def _errors_payload(err: ConfigErrors) -> list[dict[str, str]]:
    """Turn validation failures into something the editor can anchor on."""
    return [{"path": e.path, "message": e.message} for e in err.errors]


def _warnings_payload(config: Any) -> list[dict[str, str]]:
    """Turn a valid config's non-blocking advisories into editor anchors."""
    if config is None:
        return []
    return [{"path": path, "message": message} for path, message in config.warnings]


def _driver_catalogue(coordinator: Any) -> dict[str, Any]:
    """Per configured device: which settings it accepts, and their values.

    This is what makes FR-112 possible — every dropdown in the matrix editor
    is populated from the live device, never from free text.
    """
    if coordinator is None:
        return {}
    catalogue: dict[str, Any] = {}
    for key, driver in coordinator.engine.drivers.items():
        spec = coordinator.config.devices.get(key)
        catalogue[key] = {
            "driver": spec.driver if spec else None,
            "name": spec.name if spec else key,
            "settings": driver.setting_options(),
            "missingEntities": driver.missing_entities(),
            # Which roles this driver understands and what kind of entity may
            # fill each of them, so the panel offers a filtered picker rather
            # than a free-text field (FR-130).
            "roles": driver.role_catalogue(),
        }
    return catalogue


_EDITABLE_DOMAINS = (
    "switch",
    "remote",
    "select",
    "input_select",
    "sensor",
    "binary_sensor",
    "media_player",
    "button",
    "number",
    "scene",
    # The light row picks from these three as well (FR-36a).
    "light",
    "script",
    "input_boolean",
)


#: The devices this theater is built from, offered when adding one (FR-135).
#: A *type* is more specific than a driver — the Shield and the Apple TV are
#: both the generic media_player driver — so each carries its own label, icon
#: and the Home Assistant integrations whose devices are candidates for it.
#: The roles (which entity fills which slot) come from the driver class, so a
#: newly added device is wired up the same way an existing one is edited.
DEVICE_TYPES: tuple[dict[str, Any], ...] = (
    {
        "type": "beamer",
        "label": "Beamer (Barco)",
        "driver": "barco",
        "icon": "mdi:projector",
        "integrations": ("barco_pulse",),
    },
    {
        "type": "trinnov",
        "label": "Trinnov Altitude",
        "driver": "trinnov",
        "icon": "mdi:speaker-multiple",
        "integrations": ("trinnov_altitude",),
    },
    {
        "type": "madvr",
        "label": "madVR Envy",
        "driver": "madvr",
        "icon": "mdi:video-high-definition",
        "integrations": ("madvr",),
    },
    {
        "type": "zidoo",
        "label": "Zidoo Player",
        "driver": "zidoo",
        "icon": "mdi:disc-player",
        "integrations": ("zidoo",),
    },
    {
        "type": "shield",
        "label": "Nvidia Shield",
        "driver": "generic",
        "icon": "mdi:television-classic",
        "integrations": ("androidtv", "androidtv_remote"),
    },
    {
        "type": "appletv",
        "label": "Apple TV",
        "driver": "generic",
        "icon": "mdi:apple",
        "integrations": ("apple_tv",),
    },
)


def _device_types() -> list[dict[str, Any]]:
    """Build the add-a-device catalogue, each type carrying its driver's roles.

    The roles are read off the driver class so the panel can auto-wire a
    freshly added device's entities exactly the way the device editor would
    — and leave anything it cannot place for the editor to finish (FR-135).
    """
    out: list[dict[str, Any]] = []
    for entry in DEVICE_TYPES:
        cls = DRIVERS.get(entry["driver"])
        roles: list[dict[str, Any]] = []
        if cls is not None:
            required = set(cls.required_entities)
            for role, domains in cls.entity_roles.items():
                roles.append(
                    {
                        "role": role,
                        "domains": list(domains),
                        "required": role in required,
                    }
                )
        out.append(
            {
                "type": entry["type"],
                "label": entry["label"],
                "driver": entry["driver"],
                "icon": entry["icon"],
                "integrations": list(entry["integrations"]),
                "roles": roles,
            }
        )
    return out


def _ha_devices(hass: HomeAssistant) -> list[dict[str, Any]]:
    """Home Assistant devices with their wireable entities (FR-135).

    The add-a-device picker needs the real devices to choose from and, for
    each, the entities that could fill a role — so picking "Apple TV" then a
    device wires media_player and power without a word typed. Devices with no
    wireable entity are left out; there is nothing to connect them with.
    """
    devices = dr.async_get(hass)
    entities = er.async_get(hass)
    entry_domain = {
        entry.entry_id: entry.domain for entry in hass.config_entries.async_entries()
    }

    by_device: dict[str, list[dict[str, str]]] = {}
    for entry in entities.entities.values():
        if entry.device_id is None:
            continue
        domain = entry.entity_id.split(".", 1)[0]
        if domain not in _EDITABLE_DOMAINS:
            continue
        state = hass.states.get(entry.entity_id)
        name = (
            (state.attributes.get("friendly_name") if state else None)
            or entry.name
            or entry.original_name
            or entry.entity_id
        )
        by_device.setdefault(entry.device_id, []).append(
            {"id": entry.entity_id, "domain": domain, "name": str(name)}
        )

    out: list[dict[str, Any]] = []
    for device in devices.devices.values():
        device_entities = by_device.get(device.id)
        if not device_entities:
            continue
        integrations = sorted(
            {
                entry_domain[entry_id]
                for entry_id in device.config_entries
                if entry_id in entry_domain
            }
        )
        out.append(
            {
                "id": device.id,
                "name": device.name_by_user or device.name or device.id,
                "integrations": integrations,
                "area": device.area_id,
                "entities": sorted(device_entities, key=lambda e: e["id"]),
            }
        )
    return sorted(out, key=lambda d: str(d["name"]).lower())


def _areas(hass: HomeAssistant) -> list[dict[str, str | None]]:
    """List the areas the light card may be pointed at (FR-36d)."""
    floors = ar.async_get(hass)
    return sorted(
        (
            {"id": area.id, "name": area.name, "floor": area.floor_id}
            for area in floors.async_list_areas()
        ),
        key=lambda area: str(area["name"]).lower(),
    )


def _entity_areas(hass: HomeAssistant) -> dict[str, str]:
    """Which area each entity sits in, for the light screen's preview.

    Only entities the card would actually take from an area get one, by the
    same rule the card uses — an entity the editor lists but the card drops
    is a switch that does nothing. Everything else still reaches the editor
    through the catalogue; it simply has no area, which is what the device
    pickers want anyway.
    """
    entities = er.async_get(hass)
    devices = dr.async_get(hass)
    out: dict[str, str] = {}
    for entry in entities.entities.values():
        if not _is_room_entity(entry):
            continue
        area_id = _area_of(entry, devices)
        if area_id is not None:
            out[entry.entity_id] = area_id
    return out


def _entity_catalogue(hass: HomeAssistant) -> dict[str, list[dict[str, str]]]:
    """Entities the editor offers when wiring a device up (FR-130).

    Friendly names travel with the IDs: picking `switch.hodr_cs_power` out of
    a list of a few hundred switches is a very different job when the list
    reads "Hodr CS Power" as well. So does the area, so the light screen can
    show what pointing at one would actually pick up (FR-36d).
    """
    catalogue: dict[str, list[dict[str, str]]] = {
        domain: [] for domain in _EDITABLE_DOMAINS
    }
    areas = _entity_areas(hass)
    for state in hass.states.async_all(_EDITABLE_DOMAINS):
        catalogue[state.domain].append(
            {
                "id": state.entity_id,
                "name": str(state.attributes.get("friendly_name") or state.entity_id),
                "area": areas.get(state.entity_id),
            }
        )
    return {
        domain: sorted(entries, key=lambda entry: entry["name"].lower())
        for domain, entries in catalogue.items()
    }


@websocket_api.websocket_command({vol.Required("type"): "kino/config/get"})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_config_get(hass, connection, msg) -> None:
    """Return the raw config document plus what the editor needs around it.

    The *document* is returned rather than the validated objects, so a file
    that currently fails validation can still be opened and fixed (FR-110).
    """
    store = ConfigStore(hass)
    try:
        document = await store.async_read_raw()
    except ConfigNotFoundError:
        document = None
    except ConfigErrors as err:
        connection.send_error(msg["id"], "unreadable_config", str(err))
        return

    errors: list[dict[str, str]] = []
    warnings: list[dict[str, str]] = []
    if document is not None:
        try:
            warnings = _warnings_payload(validate(document))
        except ConfigErrors as err:
            errors = _errors_payload(err)

    coordinator = _first_coordinator(hass)
    connection.send_result(
        msg["id"],
        {
            "document": document,
            "path": str(store.path),
            "errors": errors,
            "warnings": warnings,
            "drivers": _driver_catalogue(coordinator),
            "entities": _entity_catalogue(hass),
            "knownDrivers": sorted(KNOWN_DRIVERS),
            "controlClasses": [c.value for c in ControlClass],
            "areas": _areas(hass),
            # Adding a device: the supported types and the real HA devices to
            # pick one from, auto-wired on selection (FR-135).
            "deviceTypes": _device_types(),
            "haDevices": _ha_devices(hass),
        },
    )


@websocket_api.websocket_command(
    {vol.Required("type"): "kino/config/validate", vol.Required("document"): dict}
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_config_validate(hass, connection, msg) -> None:
    """Validate without saving, so the editor can flag errors before you commit."""
    try:
        config = validate(msg["document"])
    except ConfigErrors as err:
        connection.send_result(
            msg["id"], {"valid": False, "errors": _errors_payload(err), "warnings": []}
        )
        return
    connection.send_result(
        msg["id"],
        {"valid": True, "errors": [], "warnings": _warnings_payload(config)},
    )


@websocket_api.websocket_command(
    {vol.Required("type"): "kino/config/save", vol.Required("document"): dict}
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_config_save(hass, connection, msg) -> None:
    """Validate, write and apply — without a Home Assistant restart (FR-115)."""
    store = ConfigStore(hass)
    try:
        config = await store.async_save(msg["document"])
    except ConfigErrors as err:
        # Nothing was written, so the running configuration is untouched.
        connection.send_result(
            msg["id"], {"saved": False, "errors": _errors_payload(err), "warnings": []}
        )
        return
    except OSError as err:
        connection.send_error(msg["id"], "write_failed", str(err))
        return

    # A real entry reload, not an engine hot-swap: entities are built from
    # the config (per-device sensors, track selects, volume bounds), so this
    # is what makes an added device appear and a removed one go away. It also
    # cancels any transition the old engine still had in flight.
    for entry_id in list(hass.data.get(DOMAIN, {})):
        await hass.config_entries.async_reload(entry_id)

    connection.send_result(
        msg["id"], {"saved": True, "errors": [], "warnings": _warnings_payload(config)}
    )


@websocket_api.websocket_command({vol.Required("type"): "kino/device_board"})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_device_board(hass, connection, msg) -> None:
    """Observed against expected, per device, live (FR-120)."""
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_ready", "Kino ist nicht bereit.")
        return

    snapshot = coordinator.engine.snapshot()
    observations = await coordinator.engine.observe_all()
    activity = coordinator.config.activities.get(snapshot.activity)

    rows = []
    for key, spec in coordinator.config.devices.items():
        observation = observations.get(key)
        driver = coordinator.engine.drivers.get(key)
        requirement = activity.devices.get(key) if activity else None
        finding = next((f for f in snapshot.drift if f.device == key), None)
        rows.append(
            {
                "key": key,
                "name": spec.name,
                "driver": spec.driver,
                "power": observation.power.value if observation else "unknown",
                "phase": observation.phase if observation else None,
                "ready": bool(driver and observation and driver.is_ready(observation)),
                "observed": dict(observation.settings) if observation else {},
                "expected": dict(requirement.settings) if requirement else {},
                "requiredByActivity": bool(requirement),
                "entities": dict(spec.entities),
                "missingEntities": driver.missing_entities() if driver else [],
                "error": observation.error if observation else None,
                "drift": finding.detail if finding else None,
            }
        )

    connection.send_result(
        msg["id"],
        {
            "activity": snapshot.activity,
            "targetActivity": snapshot.target_activity,
            "state": snapshot.state.value,
            "devices": rows,
        },
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): "kino/device_test",
        vol.Required("device"): str,
        vol.Required("action"): vol.In(["start", "stop", "apply"]),
        vol.Optional("settings", default={}): dict,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_device_test(hass, connection, msg) -> None:
    """Start, stop or reconfigure one device in isolation (FR-124)."""
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_ready", "Kino ist nicht bereit.")
        return
    device = msg["device"]
    driver = coordinator.engine.drivers.get(device)
    if driver is None:
        connection.send_error(
            msg["id"], "unknown_device", f"Unbekanntes Gerät: {device}"
        )
        return

    action = msg["action"]
    try:
        if action == "start":
            await driver.start()
        elif action == "stop":
            await driver.stop()
        else:
            await driver.apply(msg["settings"])
    except Exception as err:  # noqa: BLE001 - diagnosing is the point here
        connection.send_error(msg["id"], "device_error", str(err))
        return

    observation = await driver.observe()
    connection.send_result(
        msg["id"],
        {
            "ok": True,
            "power": observation.power.value,
            "phase": observation.phase,
            "ready": driver.is_ready(observation),
        },
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): "kino/durations/reset",
        vol.Optional("device"): vol.Any(str, None),
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_durations_reset(hass, connection, msg) -> None:
    """Throw away learned durations, per device or entirely (FR-123)."""
    coordinator = _first_coordinator(hass)
    if coordinator is None:
        connection.send_error(msg["id"], "not_ready", "Kino ist nicht bereit.")
        return
    coordinator.estimator.reset(msg.get("device"))
    await coordinator.async_persist_durations()
    connection.send_result(msg["id"], {"ok": True})
