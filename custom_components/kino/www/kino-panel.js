/**
 * Kino – admin panel.
 *
 * The single place where the theater is configured and diagnosed (§10).
 * Admin-only, registered in the sidebar by the integration itself.
 *
 * It edits the *document*, not the validated objects, and posts the whole
 * document back for validation — so `kino.yaml` stays the one contract
 * (FR-94) and a file that currently fails validation can still be opened
 * and repaired.
 *
 * The layout follows the "Kino Admin Mobile" design (claude.ai/design
 * project "Home Theater Admin Mobile UI"): a phone-style app with five
 * bottom tabs — Aktivitäten, Geräte, Status, Planer, Mehr — and pushed
 * edit screens instead of the old activity matrix. On desktop the same
 * app renders as a centered column; the navigation model never changes.
 */

const PANEL_VERSION = "0.12.0";

/* ------------------------------------------------------------------ *
 * Pure helpers — no DOM, so they can be unit-tested.                  *
 * ------------------------------------------------------------------ */

export const panelHelpers = {
  /** Deep clone that survives structuredClone being unavailable. */
  clone(value) {
    return JSON.parse(JSON.stringify(value ?? null));
  },

  /** Devices a document defines, in a stable order. */
  deviceKeys(document) {
    return Object.keys(document?.devices || {});
  },

  /** Activities a document defines, in a stable order. */
  activityKeys(document) {
    return Object.keys(document?.activities || {});
  },

  /** Sound profiles a document defines, in a stable order. */
  soundProfileKeys(document) {
    return Object.keys(document?.sound_profiles || {});
  },

  /** Sound profiles as an ordered list of `{ key, ...fields }` for editing. */
  soundProfiles(document) {
    const raw = document?.sound_profiles || {};
    return Object.entries(raw).map(([key, profile]) => ({
      key,
      name: profile?.name || "",
      icon: profile?.icon || "",
      preset: profile?.preset || "",
      upmixer: profile?.upmixer || "",
      volume: profile?.volume ?? "",
      max_db: profile?.max_db ?? "",
      sticky: !!profile?.sticky,
    }));
  },

  /** Write sound profiles back into the document, dropping blank fields. */
  setSoundProfiles(document, list) {
    if (!list || !list.length) {
      delete document.sound_profiles;
      return document;
    }
    const out = {};
    for (const item of list) {
      const entry = {};
      if (item.name) entry.name = item.name;
      if (item.icon) entry.icon = item.icon;
      if (item.preset) entry.preset = item.preset;
      if (item.upmixer) entry.upmixer = item.upmixer;
      if (item.volume !== "" && item.volume != null && !Number.isNaN(Number(item.volume))) {
        entry.volume = Number(item.volume);
      }
      if (item.max_db !== "" && item.max_db != null && !Number.isNaN(Number(item.max_db))) {
        entry.max_db = Number(item.max_db);
      }
      if (item.sticky) entry.sticky = true;
      out[item.key] = entry;
    }
    document.sound_profiles = out;
    return document;
  },

  /** A sound profile key that does not collide with existing profiles. */
  uniqueSoundProfileKey(document, base) {
    const existing = new Set(panelHelpers.soundProfileKeys(document));
    const slug = panelHelpers.slugify(base || "profil");
    if (!existing.has(slug)) return slug;
    let n = 2;
    while (existing.has(`${slug}_${n}`)) n += 1;
    return `${slug}_${n}`;
  },

  /** Rename a sound profile key and update activity references. */
  renameSoundProfileKey(document, oldKey, newKey) {
    if (!oldKey || !newKey || oldKey === newKey) return document;
    if (document.sound_profiles) {
      document.sound_profiles = panelHelpers.renameObjectKey(
        document.sound_profiles,
        oldKey,
        newKey
      );
    }
    for (const activity of Object.values(document.activities || {})) {
      if (activity.sound_profile === oldKey) activity.sound_profile = newKey;
    }
    return document;
  },

  /**
   * The per-activity requirement for one device, normalised.
   *
   * The schema accepts settings inline (`{power: true, source: zidoo}`) or
   * nested under `settings:`. The editor always works with the normalised
   * shape and writes back the inline form.
   */
  requirement(document, activityKey, deviceKey) {
    const raw = document?.activities?.[activityKey]?.devices?.[deviceKey];
    if (!raw) return { present: false, power: false, settings: {} };
    const reserved = new Set(["power", "required", "settings"]);
    const settings = raw.settings
      ? { ...raw.settings }
      : Object.fromEntries(
          Object.entries(raw).filter(([k]) => !reserved.has(k))
        );
    return {
      present: true,
      power: raw.power !== false,
      required: raw.required,
      settings,
    };
  },

  /** Write a requirement back into the document, in inline form. */
  setRequirement(document, activityKey, deviceKey, requirement) {
    const activity = document.activities[activityKey];
    activity.devices = activity.devices || {};
    if (!requirement.present) {
      delete activity.devices[deviceKey];
      return document;
    }
    const entry = { power: requirement.power !== false };
    if (requirement.required != null) entry.required = requirement.required;
    for (const [key, value] of Object.entries(requirement.settings || {})) {
      if (value !== "" && value != null) entry[key] = value;
    }
    activity.devices[deviceKey] = entry;
    return document;
  },

  /**
   * The card's light row, normalised.
   *
   * The schema accepts a bare list of entities (`lights: [scene.dark]`) as
   * well as the full object, and each entry as a bare entity ID as well as
   * an object. The editor always works with the full shape and writes back
   * the same one, so a hand-written file survives a visit to the panel.
   */
  lightPanel(document) {
    const raw = document?.settings?.lights;
    const source = Array.isArray(raw) ? { controls: raw } : raw || {};
    const controls = Array.isArray(source.controls) ? source.controls : [];
    return {
      area: source.area || "",
      exclude: Array.isArray(source.exclude) ? source.exclude.slice() : [],
      title: source.title == null ? "Licht" : String(source.title),
      position: source.position === "above" ? "above" : "below",
      controls: controls.map((entry) =>
        typeof entry === "string"
          ? { entity: entry }
          : {
              entity: entry?.entity || "",
              ...(entry?.name ? { name: entry.name } : {}),
              ...(entry?.icon ? { icon: entry.icon } : {}),
            }
      ),
    };
  },

  /**
   * Write the light row back, dropping what carries no information.
   *
   * A row with nothing in it leaves `settings.lights` out of the document
   * altogether rather than parking an empty object there.
   */
  setLightPanel(document, panel) {
    const settings = (document.settings = document.settings || {});
    const controls = (panel.controls || []).map((control) => {
      const entry = { entity: control.entity || "" };
      if (control.name) entry.name = control.name;
      if (control.icon) entry.icon = control.icon;
      // A bare entity ID is what a hand-written file looks like; keep it
      // that way when there is nothing else to say about the entry.
      return entry.name || entry.icon ? entry : entry.entity;
    });
    const title = panel.title == null ? "Licht" : String(panel.title);
    const exclude = (panel.exclude || []).filter(Boolean);
    if (
      !controls.length &&
      !panel.area &&
      !exclude.length &&
      title === "Licht" &&
      panel.position !== "above"
    ) {
      delete settings.lights;
      return document;
    }
    const out = {};
    // An area first, because that is the line that does the work.
    if (panel.area) out.area = panel.area;
    if (exclude.length) out.exclude = exclude.slice().sort();
    if (controls.length) out.controls = controls;
    if (title !== "Licht") out.title = title;
    if (panel.position === "above") out.position = "above";
    settings.lights = out;
    return document;
  },

  /** A blank activity, ready to be filled in. */
  blankActivity(name) {
    return { name, control_class: "room", devices: {} };
  },

  /** Turn a display name into a usable config key. */
  slugify(name) {
    const slug = String(name || "")
      .toLowerCase()
      .replace(/ä/g, "ae")
      .replace(/ö/g, "oe")
      .replace(/ü/g, "ue")
      .replace(/ß/g, "ss")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
    return slug || "aktivitaet";
  },

  /** A key that does not collide with anything already in the document. */
  uniqueKey(document, base) {
    const existing = new Set(panelHelpers.activityKeys(document));
    if (!existing.has(base)) return base;
    let n = 2;
    while (existing.has(`${base}_${n}`)) n += 1;
    return `${base}_${n}`;
  },

  /** A device key that does not collide with an existing device (FR-135). */
  uniqueDeviceKey(document, base) {
    const existing = new Set(panelHelpers.deviceKeys(document));
    const slug = panelHelpers.slugify(base);
    if (!existing.has(slug)) return slug;
    let n = 2;
    while (existing.has(`${slug}_${n}`)) n += 1;
    return `${slug}_${n}`;
  },

  /**
   * Wire a Home Assistant device's entities onto a driver's roles (FR-135).
   *
   * Each role lists the domains it accepts, in order of preference, so the
   * first matching entity wins — a `power` role takes the remote over the
   * media_player. When several entities share the winning domain (a Trinnov
   * has three selects), the role name is matched against the entity id and
   * friendly name to tell source from preset from upmixer; anything still
   * ambiguous is left blank for the device editor to finish, never guessed.
   */
  wireDevice(type, haDevice) {
    const entities = {};
    const used = new Set();
    const available = (haDevice && haDevice.entities) || [];
    for (const role of (type && type.roles) || []) {
      const domains = role.domains && role.domains.length ? role.domains : [];
      let pick = null;
      for (const domain of domains) {
        const inDomain = available.filter(
          (e) => e.domain === domain && !used.has(e.id)
        );
        if (!inDomain.length) continue;
        if (inDomain.length === 1) {
          pick = inDomain[0];
          break;
        }
        // Several of the right kind: let the role name break the tie.
        const needle = role.role.toLowerCase();
        pick =
          inDomain.find(
            (e) =>
              e.id.toLowerCase().includes(needle) ||
              String(e.name || "").toLowerCase().includes(needle)
          ) || null;
        // A required single-slot role still takes the first of its best
        // domain rather than nothing; an ambiguous extra role waits for a
        // human.
        if (!pick && role.required && domains.length === 1) pick = inDomain[0];
        if (pick) break;
      }
      if (pick) {
        entities[role.role] = pick.id;
        used.add(pick.id);
      }
    }
    return entities;
  },

  /** Remove a device, and every activity's reference to it (FR-135). */
  removeDevice(document, deviceKey) {
    if (document.devices) delete document.devices[deviceKey];
    for (const activity of Object.values(document.activities || {})) {
      if (activity.devices) delete activity.devices[deviceKey];
    }
    return document;
  },

  /** Rebuild an object with one key renamed, keeping every key's position. */
  renameObjectKey(object, oldKey, newKey) {
    const out = {};
    for (const key of Object.keys(object || {})) {
      out[key === oldKey ? newKey : key] = object[key];
    }
    return out;
  },

  /**
   * Rename an activity's config key, keeping its place and its references.
   *
   * The key is the id a hand-written file and the card's activity select use;
   * `off_activity` points at one by key, so it moves with the rename. The
   * display name is a separate field and is left alone.
   */
  renameActivityKey(document, oldKey, newKey) {
    if (!document.activities || oldKey === newKey) return document;
    document.activities = panelHelpers.renameObjectKey(
      document.activities,
      oldKey,
      newKey
    );
    if (document.settings && document.settings.off_activity === oldKey) {
      document.settings.off_activity = newKey;
    }
    return document;
  },

  /** Rename a device's config key, in the device list and in every activity. */
  renameDeviceKey(document, oldKey, newKey) {
    if (!document.devices || oldKey === newKey) return document;
    document.devices = panelHelpers.renameObjectKey(
      document.devices,
      oldKey,
      newKey
    );
    for (const activity of Object.values(document.activities || {})) {
      if (activity.devices && oldKey in activity.devices) {
        activity.devices = panelHelpers.renameObjectKey(
          activity.devices,
          oldKey,
          newKey
        );
      }
    }
    return document;
  },

  /** Group validation errors by the activity or device they belong to. */
  errorsByPath(errors) {
    const grouped = {};
    for (const error of errors || []) {
      const segments = error.path.split(".");
      const scope =
        segments.length >= 2 ? `${segments[0]}.${segments[1]}` : segments[0];
      (grouped[scope] = grouped[scope] || []).push(error);
    }
    return grouped;
  },

  /**
   * The entities a role may be wired to, filtered by domain.
   *
   * An empty domain list means "the driver does not say", so everything is
   * offered rather than nothing.
   */
  entityOptions(catalogue, domains) {
    const source = catalogue || {};
    const wanted =
      domains && domains.length ? domains : Object.keys(source).sort();
    const out = [];
    for (const domain of wanted) {
      for (const entry of source[domain] || []) {
        // Older payloads were plain ID strings; tolerate both.
        out.push(typeof entry === "string" ? { id: entry, name: entry } : entry);
      }
    }
    return out;
  },

  /** Colour token for a device-board power value. */
  powerColor(power, ready) {
    if (ready) return "var(--kino-teal)";
    switch (power) {
      case "transitioning":
        return "var(--kino-gold)";
      case "unavailable":
      case "unknown":
        return "var(--kino-red)";
      default:
        return "var(--kino-text3)";
    }
  },

  /** Does the observed value match what the activity expects? */
  settingMatches(observed, expected) {
    if (expected == null) return true;
    if (observed == null) return false;
    const a = Number(observed);
    const b = Number(expected);
    if (!Number.isNaN(a) && !Number.isNaN(b)) return Math.abs(a - b) < 1e-6;
    return String(observed) === String(expected);
  },

  /** Seconds -> `2,3 s` / `1:52 min`, for the transition log. */
  formatDuration(seconds) {
    if (seconds == null) return "—";
    if (seconds < 60) return `${Number(seconds).toFixed(1)} s`;
    const m = Math.floor(seconds / 60);
    const s = Math.round(seconds % 60);
    return `${m}:${String(s).padStart(2, "0")} min`;
  },

  /** Label for a planner action, in German. */
  actionLabel(kind) {
    return (
      {
        start: "starten",
        stop: "stoppen",
        reconfigure: "umkonfigurieren",
        keep: "behalten",
      }[kind] || kind
    );
  },

  /** Display name for an activity key — names, never keys (F7). */
  activityName(document, key) {
    if (key == null || key === "") return "—";
    return document?.activities?.[key]?.name || key;
  },

  /** Display name for a device key (F7). */
  deviceName(document, key) {
    return document?.devices?.[key]?.name || key;
  },

  /** "1 Messung", "12 Messungen" — no more "1 Messungen" (F8). */
  countLabel(count, singular, plural) {
    return `${count} ${count === 1 ? singular : plural}`;
  },

  /** German one-liner for a dry-run plan, built from display names (F7). */
  planSummary(actions, nameFn) {
    const parts = [];
    for (const kind of ["stop", "start", "reconfigure", "keep"]) {
      const names = (actions || [])
        .filter((a) => a.kind === kind)
        .map((a) => nameFn(a.device));
      if (names.length) {
        parts.push(`${panelHelpers.actionLabel(kind)}: ${names.join(", ")}`);
      }
    }
    return parts.length ? parts.join(" · ") : "nichts zu tun";
  },
};

/* ------------------------------------------------------------------ *
 * Static markup fragments.                                            *
 * ------------------------------------------------------------------ */

const SVG_ATTRS =
  'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
  'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';

/** The five tab icons from the mockup. */
const TAB_ICONS = {
  activities: `<svg width="20" height="20" ${SVG_ATTRS}><rect x="3" y="3" width="8" height="8" rx="2"></rect><rect x="13" y="3" width="8" height="8" rx="2"></rect><rect x="3" y="13" width="8" height="8" rx="2"></rect><rect x="13" y="13" width="8" height="8" rx="2"></rect></svg>`,
  devices: `<svg width="20" height="20" ${SVG_ATTRS}><rect x="4" y="4" width="16" height="12" rx="2"></rect><line x1="9" y1="20" x2="15" y2="20"></line></svg>`,
  board: `<svg width="20" height="20" ${SVG_ATTRS}><polyline points="3 12 8 12 10 7 14 17 16 12 21 12"></polyline></svg>`,
  planner: `<svg width="20" height="20" ${SVG_ATTRS}><circle cx="6" cy="6" r="2.5"></circle><circle cx="18" cy="18" r="2.5"></circle><path d="M8.5 6 H15 a3 3 0 0 1 3 3 v6"></path></svg>`,
  more: `<svg width="20" height="20" ${SVG_ATTRS}><circle cx="5" cy="12" r="1.6"></circle><circle cx="12" cy="12" r="1.6"></circle><circle cx="19" cy="12" r="1.6"></circle></svg>`,
};

const CHEVRON = `<svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 4 17 12 9 20"></polyline></svg>`;
const BACK_ARROW = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 4 7 12 15 20"></polyline></svg>`;

const TABS = [
  ["activities", "Aktivitäten"],
  ["devices", "Geräte"],
  ["board", "Status"],
  ["planner", "Planer"],
  ["more", "Mehr"],
];

const PLAN_BADGES = {
  stop: "STOPPEN",
  start: "STARTEN",
  reconfigure: "UMKONFIG.",
  keep: "BEHALTEN",
};

/* ------------------------------------------------------------------ *
 * Styles — the mockup's tokens, shared with the card.                 *
 * ------------------------------------------------------------------ */

const STYLES = `
:host {
  --kino-bg: oklch(0.15 0.015 265);
  --kino-surface: oklch(0.205 0.016 265);
  --kino-surface2: oklch(0.25 0.017 265);
  --kino-border: oklch(1 0 0 / 0.08);
  --kino-text: oklch(0.97 0.005 265);
  --kino-text2: oklch(0.72 0.01 265);
  --kino-text3: oklch(0.5 0.01 265);
  --kino-gold: oklch(0.78 0.15 75);
  --kino-goldText: oklch(0.18 0.03 75);
  --kino-teal: oklch(0.72 0.12 190);
  --kino-red: oklch(0.65 0.19 25);
  display: block;
  height: 100vh;
  height: 100dvh;
  overflow: hidden;
  background: var(--kino-bg);
  color: var(--kino-text);
  font-family: Manrope, var(--primary-font-family, system-ui), sans-serif;
  /* The panel sits beside Home Assistant's sidebar, so the viewport width
     lies about the space it actually has — the breakpoint queries the
     panel itself. */
  container-type: inline-size;
}
@media (prefers-color-scheme: light) {
  :host {
    --kino-bg: oklch(0.97 0.004 265);
    --kino-surface: oklch(1 0 0);
    --kino-surface2: oklch(0.93 0.006 265);
    --kino-border: oklch(0 0 0 / 0.1);
    --kino-text: oklch(0.22 0.01 265);
    --kino-text2: oklch(0.42 0.01 265);
    --kino-text3: oklch(0.58 0.01 265);
  }
}
* { -webkit-tap-highlight-color: transparent; }
:focus-visible { outline: 2px solid var(--kino-gold); outline-offset: 2px; }
@keyframes kino-pulse { 0%,100%{opacity:1} 50%{opacity:.35} }
@keyframes kino-sheet-in { from{transform:translateY(24px);opacity:0} to{transform:translateY(0);opacity:1} }
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation: none !important; transition: none !important; }
}

/* The app frame: header and tab bar pinned, the middle scrolls. */
:host > div { height: 100%; }
.app { display: flex; flex-direction: column; height: 100%; position: relative; }
.content {
  flex: 1 1 auto; overflow-y: auto; min-height: 0;
  scrollbar-width: none; overscroll-behavior: contain;
}
.content::-webkit-scrollbar { display: none; }
/* One column that reads like a big phone on a desktop monitor. */
.page {
  max-width: 720px; margin: 0 auto; width: 100%;
  padding: 2px 20px 32px; box-sizing: border-box;
}

/* -- header ---------------------------------------------------------- */
header { flex-shrink: 0; }
.hrow {
  max-width: 720px; margin: 0 auto; box-sizing: border-box;
  padding: 12px 20px 10px; min-height: 42px;
  display: flex; align-items: center; gap: 10px;
}
.iconbtn {
  width: 34px; height: 34px; border-radius: 17px; border: none;
  background: var(--kino-surface2); color: var(--kino-text2);
  display: flex; align-items: center; justify-content: center;
  cursor: pointer; padding: 0; flex-shrink: 0; font: inherit; font-size: 15px;
}
.iconbtn:hover { color: var(--kino-text); }
.titles { flex: 1; min-width: 0; }
.titlerow { display: flex; align-items: baseline; gap: 8px; }
.title {
  font-weight: 800; font-size: 15px; letter-spacing: 1.2px;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.badge {
  font-size: 10px; font-weight: 700; padding: 2px 7px; border-radius: 9px;
  background: var(--kino-surface2); color: var(--kino-text2); letter-spacing: .5px;
  flex-shrink: 0;
}
.keysub { font-family: ui-monospace, monospace; font-size: 10.5px; color: var(--kino-text3); }
.dirtymark { font-size: 11px; color: var(--kino-gold); font-weight: 700; white-space: nowrap; }

/* -- notices and errors ---------------------------------------------- */
.noticewrap { max-width: 720px; margin: 0 auto; padding: 0 20px; box-sizing: border-box; }
.notice {
  margin-bottom: 10px; padding: 10px 14px; border-radius: 12px;
  font-size: 12.5px; font-weight: 600; border: 1px solid;
}
.notice.ok { border-color: var(--kino-teal); background: oklch(0.72 0.12 190 / 0.12); }
.notice.error { border-color: var(--kino-red); background: oklch(0.65 0.19 25 / 0.12); }
.errors {
  border: 1px solid var(--kino-red); background: oklch(0.65 0.19 25 / 0.12);
  border-radius: 12px; padding: 12px 14px; margin-bottom: 14px;
}
.errors strong { font-size: 12.5px; }
.errors .escope { margin-top: 8px; font-size: 12px; font-weight: 700; }
.errors .eline { font-size: 11.5px; color: var(--kino-text2); margin-top: 3px; line-height: 1.5; }

/* The warning card: amber, never blocking — a valid config with a note. */
.warnings {
  border: 1px solid var(--kino-gold); background: oklch(0.78 0.15 75 / 0.12);
  border-radius: 12px; padding: 12px 14px; margin-bottom: 14px;
}
.warnings strong { font-size: 12.5px; color: var(--kino-gold); }
.warnings .escope { margin-top: 8px; font-size: 12px; font-weight: 700; }
.warnings .eline { font-size: 11.5px; color: var(--kino-text2); margin-top: 3px; line-height: 1.5; }

/* -- shared bits ------------------------------------------------------ */
.sub { font-size: 12px; color: var(--kino-text2); margin: 0 0 14px; line-height: 1.5; }
.mono { font-family: ui-monospace, monospace; }
.muted { color: var(--kino-text2); }
.faint { color: var(--kino-text3); }
.bad { color: var(--kino-red); }
.good { color: var(--kino-teal); }
.stack { display: flex; flex-direction: column; gap: 12px; }
.list { display: flex; flex-direction: column; gap: 10px; }
.seclabel {
  font-size: 12px; font-weight: 800; color: var(--kino-text2);
  letter-spacing: .4px; margin: 4px 2px 0;
}
.secrow { display: flex; align-items: center; gap: 10px; margin: 4px 2px 0; }
.secrow .seclabel { flex: 1; margin: 0; }

.card {
  border: 1px solid var(--kino-border); border-radius: 14px;
  background: var(--kino-surface); padding: 14px; box-sizing: border-box;
}

button { font-family: inherit; }
.primary, .ghost, .danger, .dashed {
  font: inherit; font-weight: 700; font-size: 13px; cursor: pointer;
  border-radius: 11px; padding: 11px 16px; min-height: 42px; border: none;
  box-sizing: border-box;
}
.primary { background: var(--kino-gold); color: var(--kino-goldText); font-weight: 800; }
.primary:hover { filter: brightness(1.06); }
.ghost { background: transparent; color: var(--kino-text2); border: 1px solid var(--kino-border); }
.ghost:hover { color: var(--kino-text); border-color: var(--kino-text3); }
.danger { background: transparent; color: var(--kino-red); border: 1px solid var(--kino-red); }
.dashed {
  background: transparent; color: var(--kino-text2);
  border: 1px dashed var(--kino-border); width: 100%;
}
.dashed:hover { color: var(--kino-text); border-color: var(--kino-text3); }
button:disabled { opacity: .45; cursor: not-allowed; }
.small { min-height: 34px; padding: 7px 12px; font-size: 12px; border-radius: 9px; }
.hactions { display: flex; gap: 10px; margin-top: 6px; }
.hactions > * { flex: 1; }

/* -- list rows (activities, devices, more) ---------------------------- */
.rowbtn {
  display: flex; align-items: center; gap: 12px; padding: 14px;
  border-radius: 14px; border: 1px solid var(--kino-border);
  background: var(--kino-surface); color: var(--kino-text);
  cursor: pointer; text-align: left; font: inherit;
  width: 100%; box-sizing: border-box;
}
.rowbtn:hover { border-color: var(--kino-text3); }
.glyph {
  width: 38px; height: 38px; border-radius: 11px; background: var(--kino-surface2);
  color: var(--kino-gold); display: flex; align-items: center; justify-content: center;
  font-weight: 800; font-size: 15px; flex-shrink: 0;
}
.rowbody { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.rowtitle { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.rowname { font-weight: 800; font-size: 14px; }
.rowkey {
  font-family: ui-monospace, monospace; font-size: 10.5px; color: var(--kino-text3);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.rowsub { font-size: 11.5px; color: var(--kino-text2); }
.drvbadge {
  font-size: 10.5px; font-weight: 700; padding: 3px 8px; border-radius: 10px;
  background: var(--kino-surface2); color: var(--kino-text2);
  font-family: ui-monospace, monospace; flex-shrink: 0;
}
.chev { color: var(--kino-text3); flex-shrink: 0; }

/* -- forms ------------------------------------------------------------ */
input, select, textarea {
  font: inherit; font-size: 13px; width: 100%; box-sizing: border-box;
  padding: 9px 11px; border-radius: 9px; min-height: 38px;
  border: 1px solid var(--kino-border);
  background: var(--kino-bg); color: var(--kino-text);
}
input.mono, textarea { font-family: ui-monospace, monospace; font-size: 12px; }
textarea { min-height: 420px; line-height: 1.55; resize: vertical; border-radius: 12px; padding: 12px; }
/* Below 16px iOS zooms into every focused field. */
@media (pointer: coarse) {
  input, select, textarea { font-size: 16px; }
  input.mono, textarea { font-size: 14px; }
}
.formcard { display: flex; flex-direction: column; gap: 11px; }
.frow { display: grid; grid-template-columns: 110px 1fr; gap: 10px; align-items: center; }
.frow > span { font-size: 12px; color: var(--kino-text2); }
.frow.narrowval { grid-template-columns: 1fr 110px; }
.unitrow { display: flex; align-items: center; gap: 8px; }
.unit { font-size: 11px; color: var(--kino-text3); flex-shrink: 0; }

.role { display: flex; flex-direction: column; gap: 5px; }
.rolelabel { font-size: 11.5px; font-weight: 700; color: var(--kino-text2); }
.rolewarn { font-size: 11px; color: var(--kino-red); }

/* -- device blocks inside the activity editor ------------------------- */
.devhead { display: flex; align-items: center; gap: 10px; }
.statelabel { font-size: 11.5px; font-weight: 700; flex-shrink: 0; }
.switch {
  width: 46px; height: 28px; border-radius: 14px; border: none; padding: 2px;
  cursor: pointer; background: var(--kino-surface2);
  display: flex; justify-content: flex-start; flex-shrink: 0;
  transition: background .15s ease;
}
.switch[aria-checked="true"] { background: var(--kino-gold); justify-content: flex-end; }
.knob {
  width: 24px; height: 24px; border-radius: 12px; background: #fff;
  box-shadow: 0 1px 3px rgba(0,0,0,.4); display: block;
}
.devsettings {
  margin-top: 12px; display: flex; flex-direction: column; gap: 9px;
  border-top: 1px solid var(--kino-border); padding-top: 12px;
}
.devsettings .frow { grid-template-columns: 88px 1fr; }
.devsettings .frow > span { font-size: 11.5px; }
.chip {
  justify-self: start; font-size: 11px; padding: 5px 10px; border-radius: 12px;
  background: var(--kino-surface2); color: var(--kino-text2);
}

/* -- the card's light row ---------------------------------------------- */
.areagroup { display: flex; flex-direction: column; gap: 6px; }
.arealabel {
  display: flex; align-items: baseline; justify-content: space-between;
  font-size: 10.5px; font-weight: 700; letter-spacing: .12em;
  text-transform: uppercase; color: var(--kino-text3); padding: 0 2px;
}
.arealabel .n { letter-spacing: 0; font-variant-numeric: tabular-nums; }
.arearow {
  display: flex; align-items: center; gap: 10px; padding: 8px 10px;
  border-radius: 10px; background: var(--kino-surface2);
}
.arearow .rowbody { flex: 1; min-width: 0; }
.lightrow { display: flex; flex-direction: column; gap: 10px; }
.lighthead { display: flex; align-items: center; gap: 10px; }
.lighthead .rowkey { flex: 1; }
.lightmove { display: flex; align-items: center; gap: 6px; }
.movebtn {
  width: 28px; height: 28px; border-radius: 8px; border: 1px solid var(--kino-border);
  background: transparent; color: var(--kino-text2); cursor: pointer;
  font-size: 13px; line-height: 1; flex-shrink: 0;
}
.movebtn[disabled] { opacity: .35; cursor: default; }

/* -- path map ---------------------------------------------------------- */
.pathrow {
  display: flex; flex-direction: column; gap: 6px;
  border: 1px solid var(--kino-border); border-radius: 10px; padding: 10px;
}
.pathto { display: flex; align-items: center; gap: 8px; }
.pathto .arrow { font-size: 11px; color: var(--kino-text3); flex-shrink: 0; }
.pathto input { flex: 1; }
.removebtn {
  width: 36px; height: 36px; border-radius: 9px; border: 1px solid var(--kino-red);
  background: transparent; color: var(--kino-red); cursor: pointer; flex-shrink: 0;
  font: inherit;
}

/* -- device board ------------------------------------------------------ */
.boardhead { display: flex; align-items: center; gap: 9px; }
.dot { width: 9px; height: 9px; border-radius: 5px; flex-shrink: 0; }
.dot.pulse { animation: kino-pulse 1.4s ease-in-out infinite; }
.boardname { font-weight: 800; font-size: 13.5px; flex: 1; min-width: 0; }
.boardpower { margin-top: 6px; font-size: 11.5px; color: var(--kino-text2); }
.boarderror { margin-top: 5px; font-size: 11.5px; color: var(--kino-red); }
.compare {
  margin-top: 9px; border-top: 1px solid var(--kino-border); padding-top: 9px;
  display: flex; flex-direction: column; gap: 4px;
}
.compare .crow { display: flex; gap: 8px; font-family: ui-monospace, monospace; font-size: 11px; }
.compare .ckey { color: var(--kino-text3); min-width: 64px; flex-shrink: 0; }

/* -- planner ----------------------------------------------------------- */
.pills {
  display: flex; gap: 8px; overflow-x: auto; scrollbar-width: none;
  margin: 0 -20px 14px; padding: 2px 20px;
}
.pills::-webkit-scrollbar { display: none; }
.pill {
  flex-shrink: 0; padding: 9px 16px; border-radius: 18px; border: none;
  font: inherit; font-size: 12.5px; font-weight: 700; cursor: pointer;
  background: var(--kino-surface2); color: var(--kino-text); min-height: 36px;
}
.pill:hover { filter: brightness(1.1); }
.pill.active { background: var(--kino-gold); color: var(--kino-goldText); }
.plansummary { font-size: 12.5px; font-weight: 700; margin: 0 0 12px; line-height: 1.5; }
.acard { padding: 12px 14px; border-radius: 12px; }
.ahead { display: flex; align-items: center; gap: 8px; }
.ahead .rowname { font-size: 13px; flex: 1; min-width: 0; }
.abadge {
  font-size: 10.5px; font-weight: 800; padding: 3px 9px; border-radius: 10px;
  letter-spacing: .3px; flex-shrink: 0;
  background: var(--kino-surface2); color: var(--kino-text2);
}
.abadge.stop { background: oklch(0.65 0.19 25 / 0.18); color: var(--kino-red); }
.abadge.start { background: oklch(0.72 0.12 190 / 0.16); color: var(--kino-teal); }
.abadge.reconfigure { background: oklch(0.78 0.15 75 / 0.16); color: var(--kino-gold); }
.asettings { margin-top: 6px; font-size: 11px; color: var(--kino-text2); }
.areason { margin-top: 5px; font-size: 11.5px; color: var(--kino-text3); }

/* -- log ---------------------------------------------------------------- */
.tsteps { margin-top: 6px; font-size: 10.5px; color: var(--kino-text2); line-height: 1.6; }
.terror { margin-top: 5px; font-size: 11.5px; color: var(--kino-red); }
.tdur { font-size: 11px; color: var(--kino-text3); flex-shrink: 0; }
.tstatus { font-size: 11px; font-weight: 800; flex-shrink: 0; }
.drow { display: flex; align-items: center; gap: 10px; padding: 11px 14px; border-radius: 12px; }
.dtitle { font-weight: 700; font-size: 12.5px; }
.ddetail { font-size: 11px; color: var(--kino-text3); }
.destimate { font-weight: 800; font-size: 13px; color: var(--kino-gold); flex-shrink: 0; }
.resetbtn {
  width: 34px; height: 34px; border-radius: 9px; border: 1px solid var(--kino-border);
  background: transparent; color: var(--kino-text2); cursor: pointer; flex-shrink: 0;
  font: inherit;
}
.resetbtn:hover { color: var(--kino-text); }

/* -- more --------------------------------------------------------------- */
.morefoot {
  margin-top: 8px; font-size: 11px; color: var(--kino-text3);
  text-align: center; font-family: ui-monospace, monospace;
}

/* -- save bar and tab bar ------------------------------------------------ */
.savebar { flex-shrink: 0; border-top: 1px solid var(--kino-border); background: var(--kino-surface); }
.savebar .inner {
  max-width: 720px; margin: 0 auto; box-sizing: border-box;
  display: flex; gap: 10px; padding: 10px 20px;
}
.savebar .grow { flex: 1; }
.savebar .savenote {
  max-width: 720px; margin: 0 auto; box-sizing: border-box;
  padding: 8px 20px 0; font-size: 11.5px; color: var(--kino-gold); font-weight: 700;
}

nav { flex-shrink: 0; border-top: 1px solid var(--kino-border); background: var(--kino-surface); }
.tabs {
  max-width: 720px; margin: 0 auto; box-sizing: border-box; display: flex;
  padding: 6px 8px calc(8px + env(safe-area-inset-bottom, 0px));
}
.tabbtn {
  flex: 1; display: flex; flex-direction: column; align-items: center; gap: 3px;
  padding: 7px 0 5px; border: none; background: transparent; border-radius: 10px;
  color: var(--kino-text3); cursor: pointer; font: inherit; min-height: 44px;
}
.tabbtn:hover { color: var(--kino-text2); }
.tabbtn.active, .tabbtn.active:hover { color: var(--kino-gold); }
.tabbtn .ticon { display: flex; width: 22px; height: 22px; align-items: center; justify-content: center; }
.tabbtn .tlbl { font-size: 9.5px; font-weight: 700; letter-spacing: .2px; }

/* -- dialogs: bottom sheet on a phone, centered modal on a desktop ------- */
/* Absolute against the .app frame, so a sheet covers exactly the panel. */
.overlay {
  position: absolute; inset: 0; z-index: 50; background: rgba(0,0,0,.55);
  display: flex; align-items: flex-end; justify-content: center;
}
.sheet {
  width: 100%; background: var(--kino-surface);
  border-top: 1px solid var(--kino-border); border-radius: 20px 20px 0 0;
  padding: 20px 20px calc(24px + env(safe-area-inset-bottom, 0px));
  box-sizing: border-box; animation: kino-sheet-in .18s ease;
}
.sheet .handle { width: 36px; height: 4px; border-radius: 2px; background: var(--kino-surface2); margin: 0 auto 16px; }
.sheet h3 { margin: 0 0 8px; font-size: 15px; font-weight: 800; }
.sheet .sub { margin-bottom: 14px; }
.sheet input { min-height: 44px; font-size: 14px; border-radius: 10px; margin-bottom: 14px; }
.dactions { display: flex; gap: 10px; }
.dactions > * { flex: 1; }

@container (min-width: 760px) {
  .hrow { padding-top: 18px; }
  .overlay { align-items: center; padding: 24px; }
  .sheet {
    max-width: 420px; border-radius: 16px; border: 1px solid var(--kino-border);
    padding: 22px; animation: none;
  }
  .sheet .handle { display: none; }
  .pills { flex-wrap: wrap; overflow-x: visible; }
}
`;

/* ------------------------------------------------------------------ */

/** What the card knows how to drive from a light chip — see the schema. */
const LIGHT_DOMAINS = ["scene", "script", "light", "switch", "input_boolean"];

/** What an area contributes on its own — see `_AREA_LIGHT_DOMAINS`. */
const AREA_LIGHT_DOMAINS = ["scene", "light"];

/** How many screens back the panel remembers. Far more than anyone walks. */
const NAV_DEPTH = 50;

const PanelBase = typeof HTMLElement !== "undefined" ? HTMLElement : class {};

class KinoPanel extends PanelBase {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._narrow = false;
    this._tab = "activities";
    //: The pushed detail screen:
    //: {screen: "activity"|"device"|"add-device"|"log"|"raw"|"demo", key?}.
    this._push = null;
    //: The device type chosen on the add-device screen, before a device is.
    this._addType = null;
    this._document = null;
    this._original = null;
    this._meta = {
      drivers: {},
      entities: {},
      areas: [],
      knownDrivers: [],
      controlClasses: [],
      deviceTypes: [],
      haDevices: [],
    };
    this._errors = [];
    //: Non-blocking advisories (e.g. a device no activity uses yet). Shown in
    //: amber; they never stop a save.
    this._warnings = [];
    this._notice = null;
    this._board = null;
    this._log = null;
    this._plan = null;
    this._plannerTarget = "";
    this._saving = false;
    this._rawText = "";
    //: Demo mode: the dataset, its settings as edited here, and the export.
    this._demo = null;
    this._demoSettings = null;
    this._demoRawText = "";
    //: The styled dialog replacing prompt()/confirm() (F14).
    this._dialog = null;
    //: Where we have been, newest last — see `_navPush`.
    this._nav = [];
    //: One token per browser-history entry this panel pushed, so a back
    //: gesture from the phone can be told apart from Home Assistant's own.
    this._browserTokens = [];
    this._navToken = 0;
    //: Pops we caused ourselves and must not act on twice.
    this._skipPop = 0;
  }

  set hass(hass) {
    const first = this._hass === null;
    this._hass = hass;
    if (first) this._load();
  }

  set narrow(value) {
    const changed = this._narrow !== value;
    this._narrow = value;
    // A custom panel draws its own toolbar, so it also owns the only way
    // back to the sidebar on a phone.
    if (changed && this._document) this._render();
  }

  connectedCallback() {
    this._render();
    // The phone's back gesture and the browser's back button arrive here.
    this._popListener = () => this._onPopState();
    window.addEventListener("popstate", this._popListener);
  }

  disconnectedCallback() {
    clearTimeout(this._noticeTimer);
    clearTimeout(this._validateTimer);
    if (this._popListener) window.removeEventListener("popstate", this._popListener);
    // Off screen: the trail it left is nobody's back button any more.
    this._nav = [];
    this._browserTokens = [];
    this._skipPop = 0;
  }

  /* -- navigation ------------------------------------------------------ */

  /**
   * Remember the screen being left, before opening another one.
   *
   * Every forward move calls this, so "Zurück", "Abbrechen" and the phone's
   * back gesture are one operation: put back what was on screen a moment
   * ago, rather than dropping onto the first tab.
   */
  _navPush() {
    this._nav.push({ tab: this._tab, push: this._push, dialog: this._dialog });
    if (this._nav.length > NAV_DEPTH) this._nav.shift();
    this._pushBrowserEntry();
  }

  /** Forget a step back into a screen that has been left another way. */
  _navDrop() {
    if (!this._nav.length) return;
    this._nav.pop();
    this._consumeBrowserEntry();
  }

  /** Step back one screen. False when this is the first one. */
  _navBack(fromPopState = false) {
    const previous = this._nav.pop();
    if (!previous) return false;
    this._tab = previous.tab;
    this._push = previous.push;
    this._dialog = previous.dialog;
    this._notice = null;
    if (!fromPopState) this._consumeBrowserEntry();
    if (this._tab === "board") this._loadBoard();
    this._render();
    return true;
  }

  /**
   * Leave the current screen, or fall back to its tab when it is the first.
   *
   * This is what "Zurück" and "Abbrechen" call.
   */
  _navClose() {
    if (this._navBack()) return;
    this._push = null;
    this._dialog = null;
    this._render();
  }

  /**
   * Claim one browser history entry per forward move.
   *
   * The URL is left alone — Home Assistant owns the address bar. The entry
   * exists so the back gesture has something of ours to spend instead of
   * leaving the panel.
   */
  _pushBrowserEntry() {
    if (typeof window === "undefined" || !window.history) return;
    this._navToken += 1;
    try {
      window.history.pushState(
        { kinoPanel: this._navToken },
        "",
        window.location.href
      );
    } catch (err) {
      return;
    }
    this._browserTokens.push(this._navToken);
  }

  /** Give back the entry belonging to a step the panel itself just undid. */
  _consumeBrowserEntry() {
    const token = this._browserTokens.pop();
    if (token == null || typeof window === "undefined" || !window.history) return;
    const state = window.history.state;
    // Somebody navigated on top of ours; going back would undo their move.
    if (!state || state.kinoPanel !== token) return;
    this._skipPop += 1;
    try {
      window.history.back();
    } catch (err) {
      this._skipPop -= 1;
    }
  }

  _onPopState() {
    if (this._skipPop > 0) {
      this._skipPop -= 1;
      return;
    }
    // Not one of ours: Home Assistant's own routing, left well alone.
    if (!this._browserTokens.length) return;
    this._browserTokens.pop();
    this._navBack(true);
  }

  get _dirty() {
    return JSON.stringify(this._document) !== JSON.stringify(this._original);
  }

  /* -- data ---------------------------------------------------------- */

  _ws(message) {
    return this._hass.callWS(message);
  }

  async _load() {
    try {
      const result = await this._ws({ type: "kino/config/get" });
      this._document = result.document || { version: 1, devices: {}, activities: {} };
      this._original = panelHelpers.clone(this._document);
      this._meta = {
        drivers: result.drivers || {},
        entities: result.entities || {},
        areas: result.areas || [],
        knownDrivers: result.knownDrivers || [],
        controlClasses: result.controlClasses || [],
        deviceTypes: result.deviceTypes || [],
        haDevices: result.haDevices || [],
      };
      this._errors = result.errors || [];
      this._warnings = result.warnings || [];
      this._path = result.path;
      this._rawText = JSON.stringify(this._document, null, 2);
    } catch (err) {
      this._notice = { kind: "error", text: err.message || String(err) };
    }
    this._render();
  }

  /**
   * Validate quietly after every edit, so the error card is always current
   * without a "Prüfen" button. Debounced — typing a name is not ten calls.
   */
  _scheduleValidate() {
    clearTimeout(this._validateTimer);
    this._validateTimer = setTimeout(async () => {
      try {
        const result = await this._ws({
          type: "kino/config/validate",
          document: this._document,
        });
        this._errors = result.errors || [];
        this._warnings = result.warnings || [];
        this._render();
      } catch (err) {
        // Keep the last known errors; a broken connection is not "valid".
      }
    }, 600);
  }

  async _save() {
    this._saving = true;
    this._render();
    try {
      const result = await this._ws({
        type: "kino/config/save",
        document: this._document,
      });
      this._errors = result.errors;
      this._warnings = result.warnings || [];
      if (result.saved) {
        this._original = panelHelpers.clone(this._document);
        this._notify("ok", "Gespeichert und übernommen — kein Neustart nötig.");
        await this._load();
      } else {
        this._notify(
          "error",
          "Nicht gespeichert — die bestehende Konfiguration läuft weiter."
        );
      }
    } catch (err) {
      this._notify("error", err.message);
    }
    this._saving = false;
    this._render();
  }

  _revert() {
    this._document = panelHelpers.clone(this._original);
    this._rawText = JSON.stringify(this._document, null, 2);
    this._notice = null;
    this._scheduleValidate();
    this._render();
  }

  async _loadBoard() {
    try {
      this._board = await this._ws({ type: "kino/device_board" });
    } catch (err) {
      this._board = { devices: [], error: err.message };
    }
    this._render();
  }

  async _loadLog() {
    try {
      this._log = await this._ws({ type: "kino/transition_log" });
    } catch (err) {
      this._log = { transitions: [], durations: [], error: err.message };
    }
    this._render();
  }

  async _dryRun(activity) {
    this._plannerTarget = activity;
    try {
      this._plan = await this._ws({ type: "kino/dry_run", activity });
    } catch (err) {
      this._plan = { summary: err.message, actions: [], error: true };
    }
    this._render();
  }

  async _deviceTest(device, action) {
    const name = panelHelpers.deviceName(this._document, device);
    try {
      const result = await this._ws({ type: "kino/device_test", device, action });
      this._notify(
        "ok",
        `${name}: ${action} → ${result.power}${result.ready ? " (bereit)" : ""}`
      );
    } catch (err) {
      this._notify("error", `${name}: ${err.message}`);
    }
    await this._loadBoard();
  }

  async _resetDurations(device) {
    await this._ws({ type: "kino/durations/reset", device: device || null }).catch(
      () => {}
    );
    await this._loadLog();
  }

  /* -- rendering ----------------------------------------------------- */

  _esc(value) {
    return String(value == null ? "" : value).replace(
      /[&<>"']/g,
      (c) =>
        ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]
    );
  }

  /** Ok-notices dissolve on their own; errors stay until the next action. */
  _notify(kind, text) {
    this._notice = { kind, text };
    clearTimeout(this._noticeTimer);
    if (kind === "ok") {
      this._noticeTimer = setTimeout(() => {
        this._notice = null;
        this._render();
      }, 3200);
    }
    this._render();
  }

  _render() {
    if (!this.shadowRoot) return;
    if (!this._styleEl) {
      this._styleEl = document.createElement("style");
      this._styleEl.textContent = STYLES;
      this.shadowRoot.appendChild(this._styleEl);
      this._root = document.createElement("div");
      this.shadowRoot.appendChild(this._root);
      this._root.addEventListener("click", (e) => this._onClick(e));
      this._root.addEventListener("change", (e) => this._onChange(e));
      this._root.addEventListener("input", (e) => {
        // The raw textareas keep their state without a re-render per keystroke.
        const field = e.target?.dataset?.field;
        if (field === "raw") this._rawText = e.target.value;
        else if (field === "demo-raw") this._demoRawText = e.target.value;
      });
      this._root.addEventListener("keydown", (e) => this._onKeydown(e));
    }

    if (!this._document) {
      this._root.innerHTML = `<div class="app"><div class="content"><div class="page">
        <p class="sub" style="margin-top:24px">${this._esc(
          this._notice ? this._notice.text : "Konfiguration wird geladen…"
        )}</p>
      </div></div></div>`;
      return;
    }

    // A pushed screen whose subject was deleted (raw edit, revert) pops.
    const push = this._push;
    if (push?.screen === "activity" && !this._document.activities[push.key]) {
      this._push = null;
    } else if (push?.screen === "device" && !this._document.devices[push.key]) {
      this._push = null;
    }

    this._root.innerHTML = `<div class="app">
      ${this._renderHeader()}
      <div class="noticewrap">${this._renderNotice()}</div>
      <div class="content"><div class="page">${this._renderScreen()}</div></div>
      ${this._renderSaveBar()}
      ${this._renderTabBar()}
      ${this._renderDialog()}
    </div>`;

    // A fresh innerHTML drops focus to the body; put it back where the
    // keyboard can do something. The safe button gets it in confirm dialogs,
    // so Enter never destroys and Escape always closes.
    if (this._dialog && !this.shadowRoot.activeElement) {
      const target =
        this._root.querySelector('[data-field="dialog-input"]') ||
        this._root.querySelector('.dactions [data-act="dialog-cancel"]');
      if (target) target.focus();
    }
  }

  _renderHeader() {
    const push = this._push;
    let title = "KINO";
    let sub = "";
    if (push?.screen === "activity") {
      title = panelHelpers.activityName(this._document, push.key);
      sub = push.key;
    } else if (push?.screen === "device") {
      title = panelHelpers.deviceName(this._document, push.key);
      sub = push.key;
    } else if (push?.screen === "lights") {
      title = "Licht";
    } else if (push?.screen === "sound-profiles") {
      title = "Klangprofile";
    } else if (push?.screen === "log") {
      title = "Verlauf";
    } else if (push?.screen === "raw") {
      title = "Datei";
    } else if (push?.screen === "demo") {
      title = "Demos";
    } else if (push?.screen === "add-device") {
      title = "Gerät hinzufügen";
    }

    const lead = push
      ? `<button class="iconbtn" data-act="back" aria-label="Zurück">${BACK_ARROW}</button>`
      : this._narrow
        ? '<button class="iconbtn" data-act="toggle-sidebar" aria-label="Menü">☰</button>'
        : "";

    return `<header><div class="hrow">
      ${lead}
      <div class="titles">
        <div class="titlerow">
          <span class="title">${this._esc(title)}</span>
          ${push ? "" : '<span class="badge">ADMIN</span>'}
        </div>
        ${sub ? `<div class="keysub">${this._esc(sub)}</div>` : ""}
      </div>
      ${this._dirty ? '<span class="dirtymark">● Ungespeichert</span>' : ""}
    </div></header>`;
  }

  _renderNotice() {
    if (!this._notice) return "";
    const cls = this._notice.kind === "ok" ? "ok" : "error";
    return `<div class="notice ${cls}" role="status">${this._esc(this._notice.text)}</div>`;
  }

  /**
   * Validation errors, grouped under the activity or device they belong to,
   * so ten errors in one activity read as one problem, not ten (WS-4).
   * With a scope only that subject's errors show — the edit screens stay
   * about the thing being edited.
   */
  _renderErrors(scope = null) {
    return this._renderAdvisories(this._errors, scope, {
      cls: "errors",
      heading: (n) => `${n} Fehler in der Konfiguration`,
    });
  }

  /**
   * The amber counterpart of the error card: valid, saved all the same, but
   * worth noticing — a device no activity uses yet, for instance. It never
   * blocks a save (the save bar stays enabled).
   */
  _renderWarnings(scope = null) {
    return this._renderAdvisories(this._warnings, scope, {
      cls: "warnings",
      heading: (n) => (n === 1 ? "1 Hinweis" : `${n} Hinweise`),
    });
  }

  /** Shared layout for the error and the warning card. */
  _renderAdvisories(all, scope, { cls, heading }) {
    let items = all || [];
    if (scope) {
      items = items.filter(
        (e) => e.path === scope || e.path.startsWith(`${scope}.`)
      );
    }
    if (!items.length) return "";
    const grouped = panelHelpers.errorsByPath(items);
    const scopeLabel = (group) => {
      const [head, key] = group.split(".");
      if (head === "activities" && key) {
        return `Aktivität „${this._esc(panelHelpers.activityName(this._document, key))}“`;
      }
      if (head === "devices" && key) {
        return `Gerät „${this._esc(panelHelpers.deviceName(this._document, key))}“`;
      }
      return `<span class="mono">${this._esc(group)}</span>`;
    };
    return `<div class="${cls}">
      <strong>${heading(items.length)}</strong>
      ${Object.entries(grouped)
        .map(
          ([group, list]) => `
        <div class="escope">${scopeLabel(group)}</div>
        ${list
          .map(
            (e) =>
              `<div class="eline"><span class="mono">${this._esc(e.path)}</span> — ${this._esc(e.message)}</div>`
          )
          .join("")}`
        )
        .join("")}
    </div>`;
  }

  _renderSaveBar() {
    if (!this._dirty) return "";
    // One document, one save: the bar acts on the whole configuration, not
    // the form on screen. Saying so stops "Speichern" being misread as
    // "save this device/activity".
    return `<div class="savebar">
      <div class="savenote">Noch nicht gespeichert — betrifft die ganze Konfiguration</div>
      <div class="inner">
        <button class="ghost" data-act="revert">Verwerfen</button>
        <button class="primary grow" data-act="save" ${this._saving ? "disabled" : ""}>
          ${this._saving ? "Speichert…" : "Alle Änderungen speichern"}
        </button>
      </div>
    </div>`;
  }

  _renderTabBar() {
    return `<nav><div class="tabs">
      ${TABS.map(([key, label]) => {
        const active = this._tab === key;
        return `<button class="tabbtn ${active ? "active" : ""}" data-act="tab"
          data-key="${key}" ${active ? 'aria-current="page"' : ""}>
          <span class="ticon">${TAB_ICONS[key]}</span>
          <span class="tlbl">${label}</span>
        </button>`;
      }).join("")}
    </div></nav>`;
  }

  _renderScreen() {
    const push = this._push;
    if (push?.screen === "activity") return this._renderActivityEdit(push.key);
    if (push?.screen === "device") return this._renderDeviceEdit(push.key);
    if (push?.screen === "add-device") return this._renderAddDevice();
    if (push?.screen === "lights") return this._renderLights();
    if (push?.screen === "sound-profiles") return this._renderSoundProfiles();
    if (push?.screen === "log") return this._renderLog();
    if (push?.screen === "raw") return this._renderRaw();
    if (push?.screen === "demo") return this._renderDemo();
    switch (this._tab) {
      case "devices":
        return this._renderDevices();
      case "board":
        return this._renderBoard();
      case "planner":
        return this._renderPlanner();
      case "more":
        return this._renderMore();
      default:
        return this._renderActivities();
    }
  }

  /* -- 10.1 activities (FR-110 .. FR-114) ----------------------------- */

  _renderActivities() {
    const doc = this._document;
    const rows = panelHelpers.activityKeys(doc).map((key) => {
      const activity = doc.activities[key];
      const name = activity.name || key;
      const n = Object.keys(activity.devices || {}).length;
      const parts = [activity.control_class || "room"];
      if (activity.media) parts.push("Jellyfin");
      parts.push(n === 0 ? "keine Geräte" : n === 1 ? "1 Gerät" : `${n} Geräte`);
      return `<button class="rowbtn" data-act="open-activity" data-key="${this._esc(key)}">
        <span class="glyph" aria-hidden="true">${this._esc(name.charAt(0).toUpperCase())}</span>
        <span class="rowbody">
          <span class="rowtitle">
            <span class="rowname">${this._esc(name)}</span>
            <span class="rowkey">${this._esc(key)}</span>
          </span>
          <span class="rowsub">${this._esc(parts.join(" · "))}</span>
        </span>
        ${CHEVRON}
      </button>`;
    });

    return `
      <p class="sub">Jede Aktivität einzeln bearbeiten. Werte kommen aus den
        echten Geräten. Änderungen greifen nach dem Speichern ohne Neustart.</p>
      ${this._renderErrors()}
      <div class="list">${rows.join("")}</div>
      <button class="dashed" data-act="add-activity" style="margin-top:14px">+ Aktivität</button>`;
  }

  _renderActivityEdit(key) {
    const doc = this._document;
    const activity = doc.activities[key];
    const offActivity = doc.settings?.off_activity || "aus";
    const deleteDisabled = key === offActivity;

    const devices = panelHelpers
      .deviceKeys(doc)
      .map((deviceKey) => this._renderActivityDevice(key, deviceKey));

    return `<div class="stack">
      ${this._renderErrors(`activities.${key}`)}
      ${this._renderWarnings(`activities.${key}`)}
      <div class="card formcard">
        <div class="frow"><span>Name</span>
          <input data-field="activity-name" data-activity="${this._esc(key)}"
            value="${this._esc(activity.name || "")}"></div>
        <div class="frow"><span>Schlüssel</span>
          <input class="mono" data-field="activity-key" data-activity="${this._esc(key)}"
            value="${this._esc(key)}" ${key === offActivity ? "disabled title=\"Der Schlüssel der Aus-Aktivität ist fest\"" : ""}
            aria-label="Schlüssel der Aktivität"></div>
        <div class="frow"><span>Steuerungsklasse</span>
          <select data-field="control-class" data-activity="${this._esc(key)}">
            ${this._meta.controlClasses
              .map(
                (c) =>
                  `<option value="${c}"${
                    (activity.control_class || "room") === c ? " selected" : ""
                  }>${c}</option>`
              )
              .join("")}
          </select></div>
        <div class="frow"><span>Medien</span>
          <select data-field="media" data-activity="${this._esc(key)}">
            <option value=""${!activity.media ? " selected" : ""}>keine</option>
            <option value="jellyfin"${
              activity.media === "jellyfin" ? " selected" : ""
            }>jellyfin</option>
          </select></div>
        <div class="frow"><span>Lichtszene</span>
          ${this._entitySelect("light-scene", key, activity.light_scene || "", ["scene"])}</div>
        ${
          panelHelpers.soundProfileKeys(doc).length
            ? `<div class="frow"><span>Klangprofil</span>
                <select data-field="activity-sound-profile" data-activity="${this._esc(key)}">
                  <option value=""${!activity.sound_profile ? " selected" : ""}>— unverändert —</option>
                  ${panelHelpers
                    .soundProfileKeys(doc)
                    .map((spKey) => {
                      const sp = doc.sound_profiles[spKey];
                      return `<option value="${this._esc(spKey)}"${
                        activity.sound_profile === spKey ? " selected" : ""
                      }>${this._esc(sp?.name || spKey)}</option>`;
                    })
                    .join("")}
                </select></div>`
            : ""
        }
        <div class="frow"><span>Icon</span>
          <input class="mono" data-field="icon" data-activity="${this._esc(key)}"
            placeholder="mdi:…" value="${this._esc(activity.icon || "")}"></div>
      </div>

      <div class="seclabel">GERÄTE</div>
      ${devices.join("")}

      <div class="hactions">
        <button class="ghost" data-act="duplicate-activity" data-key="${this._esc(key)}">⧉ Duplizieren</button>
        <button class="danger" data-act="delete-activity" data-key="${this._esc(key)}"
          ${deleteDisabled ? 'disabled title="Die Aus-Aktivität kann nicht gelöscht werden"' : ""}>✕ Löschen</button>
      </div>
    </div>`;
  }

  /** One device block in the activity editor: toggle plus live settings. */
  _renderActivityDevice(activityKey, deviceKey) {
    const requirement = panelHelpers.requirement(
      this._document,
      activityKey,
      deviceKey
    );
    const on = requirement.present && requirement.power;
    const name = panelHelpers.deviceName(this._document, deviceKey);
    const catalogue = this._meta.drivers[deviceKey];
    const settings = (catalogue && catalogue.settings) || {};

    const inputs = Object.entries(settings)
      .map(([settingName, described]) => {
        const value = requirement.settings[settingName];
        if (described.type === "number") {
          // A bare number reads like a mystery; the volume is dB (F11).
          const unit = settingName === "volume" ? "dB" : null;
          return `<div class="frow"><span>${this._esc(settingName)}</span>
            <div class="unitrow">
              <input type="number" step="0.5" data-field="device-setting"
                data-activity="${this._esc(activityKey)}" data-device="${this._esc(deviceKey)}"
                data-setting="${this._esc(settingName)}" value="${
                  value == null ? "" : this._esc(value)
                }">${unit ? `<span class="unit">${unit}</span>` : ""}
            </div></div>`;
        }
        const options = described.options || [];
        if (!options.length) {
          // FR-112 says never free-text — but an off device has no list. A
          // compact chip says so once; the sentence lives in the tooltip.
          return `<div class="frow"><span>${this._esc(settingName)}</span>
            <span class="chip" title="Gerät aus — Werte nicht abrufbar. Der gesetzte Wert wird beim Start angewendet.">aus · ${
              value ? `gesetzt: ${this._esc(value)}` : "—"
            }</span></div>`;
        }
        return `<div class="frow"><span>${this._esc(settingName)}</span>
          <select data-field="device-setting" data-activity="${this._esc(activityKey)}"
            data-device="${this._esc(deviceKey)}" data-setting="${this._esc(settingName)}">
            <option value="">—</option>
            ${options
              .map(
                (o) =>
                  `<option value="${this._esc(o)}"${
                    String(value) === String(o) ? " selected" : ""
                  }>${this._esc(o)}</option>`
              )
              .join("")}
          </select></div>`;
      })
      .join("");

    return `<div class="card">
      <div class="devhead">
        <span class="rowbody">
          <span class="rowname" style="font-size:13.5px">${this._esc(name)}</span>
          <span class="rowkey">${this._esc(deviceKey)}</span>
        </span>
        <span class="statelabel ${on ? "good" : "faint"}">${on ? "an" : "aus"}</span>
        <button class="switch" role="switch" aria-checked="${on}"
          aria-label="${this._esc(name)} in dieser Aktivität"
          data-act="toggle-device" data-activity="${this._esc(activityKey)}"
          data-device="${this._esc(deviceKey)}"><span class="knob"></span></button>
      </div>
      ${on && inputs ? `<div class="devsettings">${inputs}</div>` : ""}
    </div>`;
  }

  _entitySelect(field, activityKey, value, domains) {
    return `<select data-field="${field}" data-activity="${this._esc(activityKey)}">
      ${this._entityOptionsHtml(value, domains)}
    </select>`;
  }

  /**
   * The options of an entity picker.
   *
   * An entity the catalogue no longer offers — renamed in Home Assistant, or
   * removed — is kept as a marked option rather than silently swapped for
   * "—", which would look like the field was never filled in.
   */
  _entityOptionsHtml(value, domains) {
    const options = this._entityOptions(domains);
    const known = !value || options.some((o) => o.id === value);
    return [
      `<option value=""${!value ? " selected" : ""}>—</option>`,
      !known
        ? `<option value="${this._esc(value)}" selected>${this._esc(value)} (fehlt!)</option>`
        : "",
      ...options.map(
        (o) =>
          `<option value="${this._esc(o.id)}"${value === o.id ? " selected" : ""}>${this._esc(
            o.name
          )}</option>`
      ),
    ].join("");
  }

  /* -- 10.3 device wiring (FR-130) ----------------------------------- */

  /** Entities the picker for a role may offer, filtered by domain. */
  _entityOptions(domains) {
    return panelHelpers.entityOptions(this._meta.entities, domains);
  }

  _renderDevices() {
    const doc = this._document;
    const rows = panelHelpers.deviceKeys(doc).map((key) => {
      const device = doc.devices[key];
      const catalogue = this._meta.drivers[key] || {};
      const missing = catalogue.missingEntities || [];
      const wired = Object.keys(device.entities || {}).length;
      const summary = missing.length
        ? `Fehlende Entities: ${missing.join(", ")}`
        : `${panelHelpers.countLabel(wired, "Entity", "Entities")} verdrahtet`;
      return `<button class="rowbtn" data-act="open-device" data-key="${this._esc(key)}">
        <span class="rowbody">
          <span class="rowtitle">
            <span class="rowname">${this._esc(device.name || key)}</span>
            <span class="rowkey">${this._esc(key)}</span>
          </span>
          <span class="rowsub ${missing.length ? "bad" : ""}">${this._esc(summary)}</span>
        </span>
        <span class="drvbadge">${this._esc(device.driver)}</span>
        ${CHEVRON}
      </button>`;
    });

    return `
      <p class="sub">Welche Home-Assistant-Entity welches logische Gerät
        bedient. Mit <strong>*</strong> markierte Rollen braucht der Treiber
        zwingend.</p>
      ${this._renderErrors()}
      ${this._renderWarnings()}
      <div class="list">${rows.join("")}</div>
      <button class="dashed" data-act="add-device" style="margin-top:14px">+ Gerät</button>`;
  }

  _renderDeviceEdit(key) {
    const doc = this._document;
    const device = doc.devices[key];
    const catalogue = this._meta.drivers[key] || {};
    const roles =
      catalogue.roles && catalogue.roles.length
        ? catalogue.roles
        : Object.keys(device.entities || {}).map((role) => ({
            role,
            domains: [],
            required: false,
          }));

    return `<div class="stack">
      ${this._renderErrors(`devices.${key}`)}
      ${this._renderWarnings(`devices.${key}`)}
      <div class="card formcard">
        <div class="frow"><span>Treiber</span>
          <select data-field="device-driver" data-device="${this._esc(key)}">
            ${this._meta.knownDrivers
              .map(
                (d) =>
                  `<option value="${d}"${device.driver === d ? " selected" : ""}>${d}</option>`
              )
              .join("")}
          </select></div>
        <div class="frow"><span>Name</span>
          <input data-field="device-name" data-device="${this._esc(key)}"
            value="${this._esc(device.name || "")}"></div>
        <div class="frow"><span>Schlüssel</span>
          <input class="mono" data-field="device-key" data-device="${this._esc(key)}"
            value="${this._esc(key)}" aria-label="Schlüssel des Geräts"></div>
      </div>

      <div class="seclabel">ENTITIES</div>
      <div class="card formcard" style="gap:12px">
        ${roles.map((role) => this._entityPicker(key, role)).join("")}
      </div>

      <div class="card formcard">
        <div class="frow narrowval"><span>Start-Timeout (s)</span>
          <input type="number" data-field="device-number" data-device="${this._esc(key)}"
            data-key="startup_timeout" value="${device.startup_timeout ?? 180}"></div>
        <div class="frow narrowval"><span>Startdauer ≈ (s)</span>
          <input type="number" data-field="device-number" data-device="${this._esc(key)}"
            data-key="default_startup_seconds" value="${device.default_startup_seconds ?? 30}"></div>
      </div>

      ${device.driver === "zidoo" ? this._renderPathMap(key) : ""}

      <div class="hactions">
        <button class="danger" data-act="delete-device" data-key="${this._esc(key)}">✕ Gerät löschen</button>
      </div>
    </div>`;
  }

  /**
   * Add a device (FR-135): pick a type, then a real Home Assistant device.
   *
   * The type narrows the list to the integrations that device kind comes
   * from — picking "Apple TV" offers only Apple TV devices — and selecting
   * one wires its entities onto the driver's roles. Whatever cannot be placed
   * unambiguously is left for the device editor, which opens straight after.
   */
  _renderAddDevice() {
    const types = this._meta.deviceTypes || [];
    const chosen = types.find((t) => t.type === this._addType) || null;

    if (!chosen) {
      const cards = types
        .map(
          (t) => `<button class="rowbtn" data-act="pick-device-type" data-key="${this._esc(
            t.type
          )}">
            <span class="ic" aria-hidden="true"><ha-icon icon="${this._esc(t.icon)}"></ha-icon></span>
            <span class="rowbody">
              <span class="rowname">${this._esc(t.label)}</span>
              <span class="rowsub">Treiber: ${this._esc(t.driver)}</span>
            </span>
            ${CHEVRON}
          </button>`
        )
        .join("");
      return `
        <p class="sub">Welche Art von Gerät soll dazukommen? Danach wählst du
          das passende Gerät aus Home Assistant — die Entities werden
          automatisch verdrahtet.</p>
        <div class="list">${cards}</div>`;
    }

    const devices = (this._meta.haDevices || []).filter((d) =>
      (d.integrations || []).some((i) => chosen.integrations.includes(i))
    );
    const requiredRoles = (chosen.roles || []).filter((r) => r.required);

    const rows = devices.length
      ? devices
          .map((d) => {
            const wired = panelHelpers.wireDevice(chosen, d);
            const wiredRoles = Object.keys(wired);
            const missing = requiredRoles
              .filter((r) => !wired[r.role])
              .map((r) => r.role);
            const summary = missing.length
              ? `Rolle offen: ${missing.join(", ")} — im Editor ergänzen`
              : wiredRoles.length
                ? `Verdrahtet: ${wiredRoles.join(", ")}`
                : "Keine Rolle automatisch zuzuordnen";
            return `<button class="rowbtn" data-act="add-ha-device" data-key="${this._esc(d.id)}">
              <span class="rowbody">
                <span class="rowtitle">
                  <span class="rowname">${this._esc(d.name)}</span>
                  ${d.area ? `<span class="rowkey">${this._esc(d.area)}</span>` : ""}
                </span>
                <span class="rowsub ${missing.length ? "bad" : ""}">${this._esc(summary)}</span>
              </span>
              <span class="drvbadge">${this._esc((d.integrations || []).join(", "))}</span>
              ${CHEVRON}
            </button>`;
          })
          .join("")
      : `<p class="sub" style="margin:0">Kein passendes Gerät in Home Assistant
          gefunden (Integration: ${this._esc(chosen.integrations.join(", "))}).</p>`;

    return `
      <div class="card formcard">
        <div class="frow"><span>Art</span>
          <button class="ghost small" data-act="pick-device-type" data-key="">
            ${this._esc(chosen.label)} · ändern</button></div>
      </div>
      <p class="sub">Welches ${this._esc(chosen.label)}-Gerät? Die Auswahl legt
        das Gerät an und verdrahtet, was sich eindeutig zuordnen lässt.</p>
      <div class="list">${rows}</div>`;
  }

  /**
   * One role, wired through a searchable, type-filtered picker (FR-130).
   *
   * A `<datalist>` gives the browser's own search-as-you-type over a list
   * that only contains entities of the domains the driver can actually use —
   * a `power` role never offers a sensor. The field stays a text input, so an
   * entity that is currently unavailable can still be typed in, and is
   * flagged rather than silently dropped.
   */
  _entityPicker(deviceKey, role) {
    const entities = this._document.devices[deviceKey].entities || {};
    const value = entities[role.role] || "";
    const options = this._entityOptions(role.domains);
    const listId = `entities-${deviceKey}-${role.role}`;
    const missing = role.required && !value;
    const unknown = value && !options.some((o) => o.id === value);
    const hint = (role.domains || []).length
      ? role.domains.map((d) => `${d}.…`).join(" / ")
      : "entity_id";
    return `<div class="role">
      <span class="rolelabel ${missing ? "bad" : ""}">${this._esc(role.role)}${
        role.required ? " *" : ""
      }</span>
      <input class="mono" list="${listId}" placeholder="${this._esc(hint)}"
        data-field="device-entity" data-device="${this._esc(deviceKey)}"
        data-role="${this._esc(role.role)}" value="${this._esc(value)}">
      <datalist id="${listId}">
        ${options
          .map(
            (o) =>
              `<option value="${this._esc(o.id)}" label="${this._esc(o.name)}"></option>`
          )
          .join("")}
      </datalist>
      ${unknown ? '<span class="rolewarn">Diese Entity existiert nicht</span>' : ""}
    </div>`;
  }

  /** Prefix rewrites from catalogue paths to player paths (FR-46). */
  _renderPathMap(deviceKey) {
    const device = this._document.devices[deviceKey];
    const map = (device.options && device.options.path_map) || {};
    const rows = Object.entries(map)
      .map(
        ([from, to]) => `<div class="pathrow">
          <input class="mono" data-field="path-map-from" data-device="${this._esc(deviceKey)}"
            data-key="${this._esc(from)}" value="${this._esc(from)}"
            aria-label="Pfad in der Bibliothek">
          <div class="pathto">
            <span class="arrow">→</span>
            <input class="mono" data-field="path-map-to" data-device="${this._esc(deviceKey)}"
              data-key="${this._esc(from)}" value="${this._esc(to)}"
              aria-label="Pfad auf dem Player">
            <button class="removebtn" data-act="path-map-remove" data-key="${this._esc(deviceKey)}"
              data-mode="${this._esc(from)}" title="Entfernen" aria-label="Zuordnung entfernen">✕</button>
          </div>
        </div>`
      )
      .join("");
    return `<div class="card">
      <div style="font-size:12.5px;font-weight:800;margin-bottom:4px">Pfad-Zuordnung</div>
      <p class="sub" style="margin-bottom:10px">
        Links der Pfad aus der Bibliothek, rechts der Pfad, unter dem der
        Player dieselbe Datei öffnet. Ohne passenden Eintrag lässt sich ein
        Titel nicht abspielen — die Karte nennt dann den Pfad.
      </p>
      <div class="list">${rows || '<p class="sub" style="margin:0">Noch keine Zuordnung.</p>'}</div>
      <button class="dashed small" data-act="path-map-add" data-key="${this._esc(deviceKey)}"
        style="margin-top:10px">+ Zuordnung</button>
    </div>`;
  }

  /* -- 10.2 diagnostics ---------------------------------------------- */

  _renderBoard() {
    if (!this._board) {
      return '<p class="sub">Gerätestatus wird geladen…</p>';
    }
    const board = this._board;
    const nameOf = (key) => panelHelpers.activityName(this._document, key);

    // "Aktive Aktivität film" while everything shuts down reads like a lie —
    // say what the comparison is actually against. Names, never keys (F7).
    const target = board.targetActivity;
    let context;
    if (board.error) {
      context = "";
    } else if (board.state === "off") {
      context = "Das Kino ist ausgeschaltet — erwartet ist: alle Geräte aus.";
    } else if (target && target !== board.activity) {
      context = `Wechsel zu <strong>${this._esc(nameOf(target))}</strong> läuft —
        verglichen wird noch mit <strong>${this._esc(nameOf(board.activity))}</strong>.`;
    } else {
      context = `Beobachteter gegen erwarteten Zustand für die aktive Aktivität
        <strong>${this._esc(nameOf(board.activity))}</strong>.`;
    }

    const cards = (board.devices || []).map((device) => {
      const color = panelHelpers.powerColor(device.power, device.ready);
      const transitioning = device.power === "transitioning";
      const readyLabel = device.ready
        ? "bereit"
        : transitioning
          ? device.phase || "startet"
          : device.power === "unavailable" || device.power === "unknown"
            ? device.power
            : "aus";
      const readyClass = device.ready
        ? "good"
        : transitioning
          ? ""
          : device.power === "unavailable" || device.power === "unknown"
            ? "bad"
            : "faint";
      const idleButUnneeded =
        board.state === "on" && !device.requiredByActivity && device.power === "off";
      // Some drivers report the power value again as their phase — saying
      // "off (off)" helps nobody.
      const phase =
        device.phase && device.phase !== device.power ? ` (${device.phase})` : "";
      const powerLabel = idleButUnneeded
        ? `wird von „${nameOf(board.activity)}“ nicht benötigt`
        : `Zustand: ${device.power}${phase}`;

      const keys = new Set([
        ...Object.keys(device.expected || {}),
        ...Object.keys(device.observed || {}),
      ]);
      const comparison = [...keys]
        .map((key) => {
          const expected = (device.expected || {})[key];
          if (expected == null) return "";
          const observed = (device.observed || {})[key];
          const ok = panelHelpers.settingMatches(observed, expected);
          return `<div class="crow">
            <span class="ckey">${this._esc(key)}</span>
            <span class="${ok ? "good" : "bad"}">${this._esc(observed ?? "—")} / soll ${this._esc(expected)}</span>
          </div>`;
        })
        .join("");

      const problem = device.error || device.drift;

      return `<div class="card">
        <div class="boardhead">
          <span class="dot ${transitioning ? "pulse" : ""}" style="background:${color}"></span>
          <span class="boardname">${this._esc(device.name)}</span>
          <span class="statelabel ${readyClass}" ${
            transitioning ? 'style="color:var(--kino-gold)"' : ""
          }>${this._esc(readyLabel)}</span>
        </div>
        <div class="boardpower">${this._esc(powerLabel)}</div>
        ${problem ? `<div class="boarderror">${this._esc(problem)}</div>` : ""}
        ${comparison ? `<div class="compare">${comparison}</div>` : ""}
        <div class="hactions" style="margin-top:11px">
          <button class="ghost small" data-act="device-test" data-key="${this._esc(device.key)}" data-mode="start">Start</button>
          <button class="ghost small" data-act="device-test" data-key="${this._esc(device.key)}" data-mode="stop">Stopp</button>
        </div>
      </div>`;
    });

    return `
      <p class="sub">${context} Start und Stopp wirken nur auf dieses eine Gerät.</p>
      ${board.error ? `<div class="notice error">${this._esc(board.error)}</div>` : ""}
      <button class="ghost small" data-act="reload-board" style="margin-bottom:12px">↻ Aktualisieren</button>
      <div class="list">${cards.join("")}</div>`;
  }

  _renderPlanner() {
    const activities = panelHelpers.activityKeys(this._document);
    const pills = activities
      .map(
        (key) =>
          `<button class="pill ${this._plannerTarget === key ? "active" : ""}"
            data-act="dry-run" data-key="${this._esc(key)}">${this._esc(
              panelHelpers.activityName(this._document, key)
            )}</button>`
      )
      .join("");

    let result = '<p class="sub faint">Eine Aktivität wählen.</p>';
    if (this._plan) {
      const actions = (this._plan.actions || [])
        .map((a) => {
          const settings = Object.entries(a.settings || {})
            .map(([k, v]) => `${k}=${v}`)
            .join(", ");
          const badge = PLAN_BADGES[a.kind] || this._esc(String(a.kind).toUpperCase());
          return `<div class="card acard">
            <div class="ahead">
              <span class="rowname">${this._esc(
                panelHelpers.deviceName(this._document, a.device)
              )}</span>
              <span class="abadge ${this._esc(a.kind)}">${badge}</span>
            </div>
            ${settings ? `<div class="asettings mono">${this._esc(settings)}</div>` : ""}
            <div class="areason">${this._esc(a.reason)}</div>
          </div>`;
        })
        .join("");
      const summary = this._plan.error
        ? this._plan.summary
        : panelHelpers.planSummary(this._plan.actions, (key) =>
            panelHelpers.deviceName(this._document, key)
          );
      result = `<p class="plansummary ${this._plan.error ? "bad" : ""}">${this._esc(summary)}</p>
        <div class="list">${actions}</div>`;
    }

    return `
      <p class="sub">Zeigt den berechneten Unterschied vom aktuellen Zustand zu
        einer Aktivität — ohne irgendetwas auszuführen. So lässt sich eine neue
        Aktivität prüfen, bevor sie zum ersten Mal läuft.</p>
      <div class="pills hscroll">${pills}</div>
      ${result}`;
  }

  _renderMore() {
    const file = (this._path || "kino.yaml").split(/[\\/]/).pop();
    return `<div class="list">
      <button class="rowbtn" data-act="open-lights">
        <span class="rowbody">
          <span class="rowname">Licht</span>
          <span class="rowsub">Welche Szenen und Lampen die Karte anbietet</span>
        </span>
        ${CHEVRON}
      </button>
      <button class="rowbtn" data-act="open-sound-profiles">
        <span class="rowbody">
          <span class="rowname">Klangprofile</span>
          <span class="rowsub">Presets, Ziel-Lautstärke und Limits als Kacheln auf der Karte</span>
        </span>
        ${CHEVRON}
      </button>
      <button class="rowbtn" data-act="open-log">
        <span class="rowbody">
          <span class="rowname">Verlauf</span>
          <span class="rowsub">Übergänge und gelernte Dauern</span>
        </span>
        ${CHEVRON}
      </button>
      <button class="rowbtn" data-act="open-demo">
        <span class="rowbody">
          <span class="rowname">Demos</span>
          <span class="rowsub">Vorlauf und Aufnahmefenster — und die Datensicherung</span>
        </span>
        ${CHEVRON}
      </button>
      <button class="rowbtn" data-act="open-raw">
        <span class="rowbody">
          <span class="rowname">Datei</span>
          <span class="rowsub">Das Dokument als JSON — sichern und einspielen</span>
        </span>
        ${CHEVRON}
      </button>
    </div>
    <div class="morefoot">kino-panel ${PANEL_VERSION} · ${this._esc(file)} · .bak wird behalten</div>`;
  }

  /* -- 10.3 the card's light row (FR-36a) ----------------------------- */

  /**
   * Which light controls the card offers, in which order, and where.
   *
   * The row is the one thing on the card that has nothing to do with an
   * activity — it is there with the theater off — so it is configured here
   * rather than per activity. Its order is the order on the card.
   */
  /** What pointing at this area would pick up, as the card will see it. */
  _areaEntities(areaId) {
    if (!areaId) return [];
    const catalogue = this._meta.entities || {};
    const found = [];
    for (const domain of AREA_LIGHT_DOMAINS) {
      for (const entry of catalogue[domain] || []) {
        if (entry && entry.area === areaId) found.push({ ...entry, domain });
      }
    }
    return found.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  /**
   * The area's entities, scenes apart from lamps.
   *
   * They are two different things on the card — a scene is the whole room in
   * one tap, a lamp is one fitting — so mixing them into one alphabetical
   * list made the screen read as a pile of entities rather than as the card
   * it configures.
   */
  _renderAreaGroups(found, excluded) {
    const groups = [
      ["Szenen", found.filter((entry) => entry.domain === "scene")],
      ["Lichter", found.filter((entry) => entry.domain === "light")],
    ];
    return groups
      .filter(([, entries]) => entries.length)
      .map(
        ([label, entries]) => `<div class="areagroup">
          <div class="arealabel">
            <span>${label}</span>
            <span class="n">${
              entries.filter((e) => !excluded.has(e.id)).length
            } / ${entries.length}</span>
          </div>
          <div class="list" style="gap:6px">${entries
            .map((entry) => this._renderAreaRow(entry, !excluded.has(entry.id)))
            .join("")}</div>
        </div>`
      )
      .join("");
  }

  /** One discovered entity, with the switch that leaves it out. */
  _renderAreaRow(entry, shown) {
    return `<div class="arearow">
      <span class="rowbody">
        <span class="rowname">${this._esc(entry.name)}</span>
        <span class="rowkey">${this._esc(entry.id)}</span>
      </span>
      <button class="switch" role="switch" aria-checked="${shown}"
        aria-label="${this._esc(entry.name)} anzeigen"
        data-act="light-area-toggle" data-key="${this._esc(entry.id)}">
        <span class="knob"></span></button>
    </div>`;
  }

  _renderLights() {
    const panel = panelHelpers.lightPanel(this._document);
    const areaName = (this._meta.areas || []).find((a) => a.id === panel.area);
    const found = this._areaEntities(panel.area);
    const excluded = new Set(panel.exclude || []);
    const shown = found.filter((e) => !excluded.has(e.id));

    const areaBlock = `<div class="card formcard">
      <div class="frow"><span>Bereich</span>
        <select data-field="light-area">
          <option value=""${!panel.area ? " selected" : ""}>— von Hand —</option>
          ${(this._meta.areas || [])
            .map(
              (a) =>
                `<option value="${this._esc(a.id)}"${
                  panel.area === a.id ? " selected" : ""
                }>${this._esc(a.name)}</option>`
            )
            .join("")}
        </select></div>
      ${
        panel.area
          ? `<p class="sub" style="margin:0">
              ${
                found.length
                  ? `${shown.length} von ${found.length} Einträgen aus
                     „${this._esc(areaName ? areaName.name : panel.area)}“.
                     Ein Bereich enthält mehr als eine Lichtzeile braucht —
                     Doppelgänger und Fremdkörper hier abwählen.`
                  : `In diesem Bereich liegen keine Lichter oder Szenen.
                     In Home Assistant unter Einstellungen → Bereiche
                     zuordnen — dann füllt sich die Karte von selbst.`
              }
            </p>
            ${this._renderAreaGroups(found, excluded)}`
          : `<p class="sub" style="margin:0">
              Ohne Bereich zeigt die Karte genau die Einträge unten — und
              sonst nichts.
            </p>`
      }
    </div>`;

    const rows = panel.controls
      .map((control, index) => {
        const entity = control.entity || "";
        const domain = entity.split(".")[0];
        const kind =
          domain === "scene" || domain === "script"
            ? "wird angewendet"
            : "schaltet um";
        return `<div class="card lightrow">
          <div class="lighthead">
            <span class="rowkey">${this._esc(entity ? kind : "leer")}</span>
            <div class="lightmove">
              <button class="movebtn" data-act="light-up" data-key="${index}"
                title="Nach oben" aria-label="Nach oben"${index === 0 ? " disabled" : ""}>↑</button>
              <button class="movebtn" data-act="light-down" data-key="${index}"
                title="Nach unten" aria-label="Nach unten"${
                  index === panel.controls.length - 1 ? " disabled" : ""
                }>↓</button>
              <button class="removebtn" data-act="light-remove" data-key="${index}"
                title="Entfernen" aria-label="Eintrag entfernen">✕</button>
            </div>
          </div>
          <div class="frow"><span>Entity</span>
            <select data-field="light-entity" data-key="${index}">
              ${this._entityOptionsHtml(entity, LIGHT_DOMAINS)}
            </select></div>
          <div class="frow"><span>Beschriftung</span>
            <input data-field="light-name" data-key="${index}"
              placeholder="Name aus Home Assistant"
              value="${this._esc(control.name || "")}"></div>
          <div class="frow"><span>Icon</span>
            <input class="mono" data-field="light-icon" data-key="${index}"
              placeholder="mdi:…" value="${this._esc(control.icon || "")}"></div>
        </div>`;
      })
      .join("");

    return `<div class="stack">
      ${this._renderErrors("settings.lights")}
      <p class="sub" style="margin:0">
        Szenen und Lampen, die die Karte direkt schaltet — sichtbar auch,
        wenn das Kino aus ist. Eine Szene wird angewendet, eine Lampe oder ein
        Schalter schaltet um. Am einfachsten den Bereich wählen, in dem das
        Kino liegt: Home Assistant weiß bereits, was darin hängt.
      </p>
      <div class="card formcard">
        <div class="frow"><span>Überschrift</span>
          <input data-field="light-title" placeholder="Licht"
            value="${this._esc(panel.title)}"></div>
        <div class="frow"><span>Position</span>
          <select data-field="light-position">
            <option value="below"${panel.position !== "above" ? " selected" : ""}>unter den Aktivitäten</option>
            <option value="above"${panel.position === "above" ? " selected" : ""}>über den Aktivitäten</option>
          </select></div>
      </div>

      ${areaBlock}

      <div class="seclabel">${
        panel.area ? "ZUSÄTZLICH UND BESCHRIFTUNG" : "EINTRÄGE"
      }</div>
      ${
        panel.area
          ? `<p class="sub" style="margin:0">
              Nur nötig für etwas außerhalb des Bereichs — oder um einem
              Eintrag einen eigenen Namen oder ein eigenes Icon zu geben.
            </p>`
          : ""
      }
      ${rows || '<p class="sub" style="margin:0">Noch kein Eintrag.</p>'}
      <button class="dashed" data-act="light-add">+ Eintrag</button>
    </div>`;
  }

  _renderSoundProfiles() {
    const doc = this._document;
    const profiles = panelHelpers.soundProfiles(doc);
    const volDevice = doc.settings?.volume?.device;
    const driverSettings =
      (volDevice && this._meta.drivers?.[volDevice]?.settings) || {};
    const presetOptions = driverSettings.preset?.options || [];
    const upmixerOptions = (driverSettings.upmixer?.options || []).filter(
      (o) => o !== "none"
    );

    const optHtml = (options, current, blankLabel) => {
      const seen = new Set(options);
      const list = [
        `<option value=""${!current ? " selected" : ""}>${blankLabel}</option>`,
      ];
      if (current && !seen.has(current)) {
        list.push(
          `<option value="${this._esc(current)}" selected>${this._esc(current)}</option>`
        );
      }
      for (const opt of options) {
        list.push(
          `<option value="${this._esc(opt)}"${
            current === opt ? " selected" : ""
          }>${this._esc(opt)}</option>`
        );
      }
      return list.join("");
    };

    const formatDb = (v) => {
      if (v === "" || v == null || Number.isNaN(Number(v))) return null;
      const n = Number(v);
      const abs = Number.isInteger(n)
        ? String(Math.abs(n))
        : Math.abs(n).toFixed(1).replace(".", ",");
      return `${n < 0 ? "−" : ""}${abs} dB`;
    };

    const rows = profiles
      .map((profile, index) => {
        const volNum =
          profile.volume === "" || profile.volume == null
            ? null
            : Number(profile.volume);
        const maxNum =
          profile.max_db === "" || profile.max_db == null
            ? null
            : Number(profile.max_db);
        const exceedsCap =
          volNum != null &&
          maxNum != null &&
          !Number.isNaN(volNum) &&
          !Number.isNaN(maxNum) &&
          volNum > maxNum;
        const sub = [
          formatDb(profile.volume),
          maxNum != null ? `Max. ${formatDb(maxNum)}` : null,
          profile.sticky ? "Bleibt aktiv" : null,
        ]
          .filter(Boolean)
          .join(" · ");
        return `<div class="card lightrow">
          <div class="lighthead">
            <span class="rowbody">
              <span class="rowname">${this._esc(profile.name || profile.key)}</span>
              <span class="rowkey">${this._esc(sub || profile.key)}</span>
            </span>
            <div class="lightmove">
              <button class="movebtn" data-act="sp-up" data-key="${index}"
                title="Nach oben" aria-label="Nach oben"${index === 0 ? " disabled" : ""}>↑</button>
              <button class="movebtn" data-act="sp-down" data-key="${index}"
                title="Nach unten" aria-label="Nach unten"${
                  index === profiles.length - 1 ? " disabled" : ""
                }>↓</button>
              <button class="removebtn" data-act="sp-remove" data-key="${index}"
                title="Entfernen" aria-label="Klangprofil entfernen">✕</button>
            </div>
          </div>
          ${
            exceedsCap
              ? `<div class="notice error" role="alert">Ziel-Lautstärke (${this._esc(formatDb(volNum))}) überschreitet die Höchstlautstärke (${this._esc(formatDb(maxNum))}).</div>`
              : ""
          }
          <label class="frow"><span>Name</span>
            <input data-field="sp-name" data-key="${index}"
              placeholder="z. B. Baby Safe"
              value="${this._esc(profile.name)}"></label>
          <label class="frow"><span>Schlüssel</span>
            <input class="mono" data-field="sp-key" data-key="${index}"
              value="${this._esc(profile.key)}"></label>
          <label class="frow"><span>Preset</span>
            <select data-field="sp-preset" data-key="${index}"${
              !presetOptions.length && !profile.preset ? " disabled" : ""
            }>
              ${optHtml(
                presetOptions,
                profile.preset,
                presetOptions.length ? "— unverändert —" : "— Prozessor aus —"
              )}
            </select></label>
          <label class="frow"><span>Raumklang</span>
            <select data-field="sp-upmixer" data-key="${index}"${
              !upmixerOptions.length && !profile.upmixer ? " disabled" : ""
            }>
              ${optHtml(
                upmixerOptions,
                profile.upmixer,
                upmixerOptions.length ? "— unverändert —" : "— Prozessor aus —"
              )}
            </select></label>
          <label class="frow"><span>Lautstärke (dB)</span>
            <input type="number" step="0.5" data-field="sp-volume" data-key="${index}"
              placeholder="z. B. -50"
              value="${this._esc(profile.volume === "" ? "" : String(profile.volume))}"></label>
          <label class="frow"><span>Max. Lautstärke</span>
            <input type="number" step="0.5" data-field="sp-max-db" data-key="${index}"
              placeholder="Standard (${this._esc(formatDb(doc.settings?.volume?.max_db ?? -20))})"
              value="${this._esc(profile.max_db === "" ? "" : String(profile.max_db))}"></label>
          <label class="frow"><span>Symbol</span>
            <input class="mono" data-field="sp-icon" data-key="${index}"
              placeholder="mdi:tune-variant"
              value="${this._esc(profile.icon)}"></label>
          <div class="frow"><span>Bei Aktivitätswechsel beibehalten</span>
            <button class="switch" role="switch" aria-checked="${profile.sticky}"
              aria-label="${this._esc(profile.name || profile.key)} bei Aktivitätswechsel beibehalten"
              data-act="sp-sticky" data-key="${index}">
              <span class="knob"></span></button></div>
        </div>`;
      })
      .join("");

    return `<div class="stack">
      ${this._renderErrors("sound_profiles")}
      ${this._renderWarnings("sound_profiles")}
      <p class="sub" style="margin:0">
        Klangprofile kombinieren Preset, Raumklang, Ziel-Lautstärke und eine
        optionale Höchstlautstärke — unabhängig von der laufenden Aktivität.
        Aktivieren Sie „Bei Aktivitätswechsel beibehalten“ für Profile wie Baby
        Safe, die beim Wechsel zu einer anderen Aktivität nicht überschrieben
        werden sollen.
      </p>
      ${rows || '<p class="sub" style="margin:0">Noch kein Klangprofil konfiguriert.</p>'}
      <button class="dashed" data-act="sp-add">+ Klangprofil</button>
    </div>`;
  }

  _renderLog() {
    if (!this._log) {
      return '<p class="sub">Verlauf wird geladen…</p>';
    }
    const activityName = (key) => panelHelpers.activityName(this._document, key);
    const deviceName = (key) => panelHelpers.deviceName(this._document, key);

    const transitions = (this._log.transitions || [])
      .slice()
      .reverse()
      .map((t) => {
        const steps = (t.steps || [])
          .map(
            (s) =>
              `${deviceName(s.device)} ${panelHelpers.actionLabel(s.kind)} ${panelHelpers.formatDuration(s.seconds)}`
          )
          .join(" · ");
        return `<div class="card acard">
          <div class="ahead">
            <span class="rowname">${this._esc(activityName(t.from_activity))} → ${this._esc(
              activityName(t.to_activity)
            )}</span>
            <span class="tstatus ${t.succeeded ? "good" : "bad"}">${
              t.succeeded ? "ok" : "Fehler"
            }</span>
            <span class="tdur">${panelHelpers.formatDuration(t.duration_seconds)}</span>
          </div>
          ${steps ? `<div class="tsteps mono">${this._esc(steps)}</div>` : ""}
          ${t.error ? `<div class="terror">${this._esc(t.error)}</div>` : ""}
        </div>`;
      })
      .join("");

    const durations = (this._log.durations || [])
      .map(
        (d) => `<div class="card drow">
          <span class="rowbody" style="gap:1px">
            <span class="dtitle">${this._esc(deviceName(d.device))} · ${this._esc(d.kind)}${
              d.from ? ` (${this._esc(d.from)})` : ""
            }</span>
            <span class="ddetail">${panelHelpers.countLabel(
              d.samples,
              "Messung",
              "Messungen"
            )}, ${panelHelpers.formatDuration(d.min_seconds)}–${panelHelpers.formatDuration(
              d.max_seconds
            )}</span>
          </span>
          <span class="destimate">${panelHelpers.formatDuration(d.seconds)}</span>
          <button class="resetbtn" data-act="reset-durations" data-key="${this._esc(d.device)}"
            title="Zurücksetzen" aria-label="Gelernte Dauern für ${this._esc(
              deviceName(d.device)
            )} zurücksetzen">↺</button>
        </div>`
      )
      .join("");

    return `
      ${this._log.error ? `<div class="notice error">${this._esc(this._log.error)}</div>` : ""}
      <div class="secrow" style="margin-bottom:10px">
        <span class="seclabel">ÜBERGÄNGE</span>
        <button class="ghost small" data-act="reload-log">↻ Aktualisieren</button>
      </div>
      <div class="list">${transitions || '<p class="sub" style="margin:0">Noch keine Übergänge.</p>'}</div>
      <div class="secrow" style="margin:20px 2px 10px">
        <span class="seclabel">GELERNTE DAUERN</span>
        <button class="danger small" data-act="reset-durations">Alle zurücksetzen</button>
      </div>
      <div class="list" style="gap:8px">${
        durations || '<p class="sub" style="margin:0">Noch nichts gelernt.</p>'
      }</div>`;
  }

  /* -- 10.3 export / import (FR-134) --------------------------------- */

  _renderRaw() {
    return `<div class="stack">
      <p class="sub" style="margin:0">
        Das komplette Dokument als JSON — zum Sichern, Versionieren oder für
        eine Änderung, die der Editor nicht abbildet. Gespeichert wird als
        YAML nach <span class="mono">${this._esc(this._path || "kino.yaml")}</span>;
        die vorherige Fassung bleibt als <span class="mono">.bak</span> liegen.
      </p>
      <div class="hactions" style="margin-top:0">
        <button class="ghost" data-act="copy-raw">In die Zwischenablage</button>
        <button class="primary" data-act="apply-raw">Übernehmen</button>
      </div>
      <textarea data-field="raw" spellcheck="false"
        aria-label="Konfiguration als JSON">${this._esc(this._rawText)}</textarea>
    </div>`;
  }

  /* -- 10.4 demo mode: settings and backup ---------------------------- */

  /**
   * Demo settings and the export/import of the whole demo dataset.
   *
   * Clips and showcases do not live in `kino.yaml` — they are the
   * integration's own storage, backed up with Home Assistant — so this screen
   * saves on its own rather than riding the document's save bar.
   */
  _renderDemo() {
    const demo = this._demo;
    if (!demo) return '<p class="sub">Demo-Daten werden geladen…</p>';
    const settings = this._demoSettings || {};
    const number = (field, label, hint, step = "1") =>
      `<div class="frow"><span>${label}</span>
        <input type="number" step="${step}" data-field="demo-${field}"
          value="${this._esc(settings[field] ?? "")}" aria-label="${label}">
      </div>
      ${hint ? `<p class="sub" style="margin:2px 0 12px">${hint}</p>` : ""}`;
    const flag = (field, label, hint) =>
      `<div class="frow"><span>${label}</span>
        <input type="checkbox" data-field="demo-${field}"
          ${settings[field] ? "checked" : ""} aria-label="${label}">
      </div>
      ${hint ? `<p class="sub" style="margin:2px 0 12px">${hint}</p>` : ""}`;

    return `<div class="stack">
      <div class="secrow" style="margin:0 2px 10px">
        <span class="seclabel">BESTAND</span>
      </div>
      <p class="sub" style="margin:0">
        ${panelHelpers.countLabel(demo.clips.length, "Clip", "Clips")} und
        ${panelHelpers.countLabel(
          demo.showcases.length,
          "Showcase",
          "Showcases"
        )}. Angelegt und bearbeitet wird auf der Karte — hier stehen die
        Einstellungen, die für die ganze Anlage gelten, und die Sicherung.
      </p>

      <div class="secrow" style="margin:20px 2px 10px">
        <span class="seclabel">WIEDERGABE</span>
      </div>
      ${number(
        "leadInSeconds",
        "Vorlauf (s)",
        "Die Signalkette braucht nach einem Sprung ein paar Sekunden, bis Bild und Ton verriegelt sind. Der Clip startet um diese Zeit früher — die gespeicherten Zeitmarken bleiben unangetastet.",
        "0.5"
      )}
      ${number(
        "retroCaptureSeconds",
        "Rückgriff (s)",
        "Wie weit „Demo erstellen“ von der aktuellen Position zurückreicht."
      )}
      ${number(
        "confirmTimeoutSeconds",
        "Bestätigung (s)",
        "So lange wartet ein A/B-Wechsel auf die Bestätigung der Hardware, bevor er mit einem Hinweis trotzdem weitermacht.",
        "0.5"
      )}
      ${flag(
        "muteDuringLeadIn",
        "Vorlauf stumm",
        "Während des Vorlaufs stumm schalten und zum Clip-Anfang aufziehen."
      )}
      ${flag(
        "rampOut",
        "Ausblenden",
        "Die letzten Momente leiser ziehen, damit der Schnitt aus lautem Material weicher wird."
      )}
      ${flag(
        "preflightFormatCheck",
        "Formatprüfung",
        "Vor dem Clip melden, wenn das ankommende Tonformat nicht dem erwarteten entspricht."
      )}
      <div class="hactions" style="margin-top:4px">
        <button class="primary" data-act="demo-save-settings">Einstellungen speichern</button>
      </div>

      <div class="secrow" style="margin:24px 2px 10px">
        <span class="seclabel">SICHERUNG</span>
      </div>
      <p class="sub" style="margin:0">
        Clips, Showcases und Einstellungen als JSON — zum Sichern oder um sie
        auf eine andere Anlage zu übernehmen. Das Einspielen
        <strong>ersetzt den gesamten Bestand</strong>.
      </p>
      <div class="hactions" style="margin-top:0">
        <button class="ghost" data-act="demo-copy">In die Zwischenablage</button>
        <button class="danger" data-act="demo-import">Einspielen</button>
      </div>
      <textarea data-field="demo-raw" spellcheck="false"
        aria-label="Demo-Daten als JSON">${this._esc(this._demoRawText)}</textarea>
    </div>`;
  }

  async _loadDemo() {
    try {
      const data = await this._ws({ type: "kino/demo/data" });
      this._demo = data;
      this._demoSettings = { ...data.settings };
      const document = await this._ws({
        type: "kino/demo/transfer",
        action: "export",
      });
      this._demoRawText = JSON.stringify(document.document, null, 2);
    } catch (err) {
      this._notify("error", err.message || "Demo-Daten sind nicht erreichbar.");
    }
    this._render();
  }

  /* -- dialogs --------------------------------------------------------- */

  /** The sheet-style dialog that replaced prompt()/confirm() (F14). */
  _renderDialog() {
    const d = this._dialog;
    if (!d) return "";
    let title;
    let body = "";
    let input = "";
    let confirmLabel = "OK";
    let danger = false;
    if (d.kind === "add-activity") {
      title = "Neue Aktivität";
      body =
        "Der Schlüssel wird aus dem Namen abgeleitet. Wirksam wird das erst mit „Speichern“.";
      input =
        '<input data-field="dialog-input" placeholder="Name der Aktivität" autocomplete="off">';
      confirmLabel = "Anlegen";
    } else if (d.kind === "delete-activity") {
      title = `Aktivität „${this._esc(
        panelHelpers.activityName(this._document, d.key)
      )}“ löschen?`;
      body =
        "Die Aktivität und ihre Geräteeinstellungen werden entfernt. Wirksam wird das erst mit „Speichern“.";
      confirmLabel = "Löschen";
      danger = true;
    } else if (d.kind === "delete-device") {
      title = `Gerät „${this._esc(
        panelHelpers.deviceName(this._document, d.key)
      )}“ löschen?`;
      body =
        "Das Gerät und seine Verdrahtung werden entfernt, und aus jeder Aktivität, die es nutzt. Wirksam wird das erst mit „Speichern“.";
      confirmLabel = "Löschen";
      danger = true;
    } else if (d.kind === "delete-sound-profile") {
      title = `Klangprofil „${this._esc(d.name || d.key)}“ entfernen?`;
      body = `Dieses Profil ist Standard für: ${this._esc(
        (d.refs || []).join(", ")
      )}. Die Zuordnung wird dort entfernt. Wirksam wird das erst mit „Speichern“.`;
      confirmLabel = "Entfernen";
      danger = true;
    } else if (d.kind === "demo-import") {
      title = "Demo-Daten einspielen?";
      body =
        "Alle vorhandenen Clips, Showcases und Einstellungen werden durch den eingefügten Stand ersetzt. Das lässt sich nicht rückgängig machen.";
      confirmLabel = "Einspielen";
      danger = true;
    } else if (d.kind === "reset-durations") {
      title = d.key
        ? `Gelernte Dauern für „${this._esc(
            panelHelpers.deviceName(this._document, d.key)
          )}“ zurücksetzen?`
        : "Alle gelernten Dauern zurücksetzen?";
      body =
        "Die Restzeit-Anzeige beginnt danach wieder bei den konfigurierten Standardwerten.";
      confirmLabel = "Zurücksetzen";
      danger = true;
    }
    return `<div class="overlay" data-act="dialog-cancel">
      <div class="sheet" data-act="dialog-noop" role="dialog" aria-modal="true"
        aria-label="${title.replace(/"/g, "&quot;")}">
        <div class="handle"></div>
        <h3>${title}</h3>
        <p class="sub">${body}</p>
        ${input}
        <div class="dactions">
          <button class="ghost" data-act="dialog-cancel">Abbrechen</button>
          <button class="${danger ? "danger" : "primary"}" data-act="dialog-confirm">${confirmLabel}</button>
        </div>
      </div>
    </div>`;
  }

  async _confirmDialog() {
    const dialog = this._dialog;
    const input = this._root.querySelector('[data-field="dialog-input"]');
    this._dialog = null;
    // Answered, so the step back into the dialog goes with it — nobody wants
    // "zurück" to re-open the confirmation they just gave.
    this._navDrop();
    if (!dialog) return;
    if (dialog.kind === "add-activity") {
      const name = input && input.value.trim();
      if (!name) {
        this._render();
        return;
      }
      const newKey = panelHelpers.uniqueKey(
        this._document,
        panelHelpers.slugify(name)
      );
      this._document.activities[newKey] = panelHelpers.blankActivity(name);
      // Straight into the editor — a new activity is created to be filled in.
      this._navPush();
      this._tab = "activities";
      this._push = { screen: "activity", key: newKey };
      this._scheduleValidate();
      this._render();
    } else if (dialog.kind === "delete-activity") {
      delete this._document.activities[dialog.key];
      if (this._push?.screen === "activity" && this._push.key === dialog.key) {
        this._push = null;
      }
      this._scheduleValidate();
      this._render();
    } else if (dialog.kind === "delete-device") {
      panelHelpers.removeDevice(this._document, dialog.key);
      if (this._push?.screen === "device" && this._push.key === dialog.key) {
        this._push = null;
      }
      this._scheduleValidate();
      this._render();
    } else if (dialog.kind === "delete-sound-profile") {
      this._editSoundProfiles((list) => {
        const idx = list.findIndex((p) => p.key === dialog.key);
        if (idx !== -1) list.splice(idx, 1);
        for (const act of Object.values(this._document.activities || {})) {
          if (act.sound_profile === dialog.key) delete act.sound_profile;
        }
      });
    } else if (dialog.kind === "reset-durations") {
      this._render();
      await this._resetDurations(dialog.key || null);
    } else if (dialog.kind === "demo-import") {
      this._render();
      await this._importDemo();
    }
  }

  /** Replace the whole demo dataset with what is in the textarea. */
  async _importDemo() {
    let document;
    try {
      document = JSON.parse(this._demoRawText);
    } catch (err) {
      this._notify("error", `Kein gültiges JSON: ${err.message}`);
      this._render();
      return;
    }
    try {
      await this._ws({
        type: "kino/demo/transfer",
        action: "import",
        document,
      });
    } catch (err) {
      this._notify("error", err.message);
      this._render();
      return;
    }
    // Re-read rather than trust the paste: what the store made of it is what
    // the theater will actually play.
    await this._loadDemo();
    this._notify(
      "ok",
      `Eingespielt — ${panelHelpers.countLabel(
        this._demo ? this._demo.clips.length : 0,
        "Clip",
        "Clips"
      )}.`
    );
    this._render();
  }

  /* -- events -------------------------------------------------------- */

  _onKeydown(event) {
    if (event.key === "Escape" && this._dialog) {
      this._navClose();
    } else if (
      event.key === "Enter" &&
      event.target?.dataset?.field === "dialog-input"
    ) {
      this._confirmDialog();
    }
  }

  async _onClick(event) {
    const target = event.target.closest("[data-act]");
    if (!target) return;
    const { act, key, mode, activity, device } = target.dataset;

    switch (act) {
      case "toggle-sidebar":
        this.dispatchEvent(
          new CustomEvent("hass-toggle-menu", { bubbles: true, composed: true })
        );
        break;
      case "tab":
        if (this._tab === key && !this._push) break;
        this._navPush();
        this._tab = key;
        this._push = null;
        this._notice = null;
        // The board is live data — refresh it on the way in.
        if (key === "board") this._loadBoard();
        this._render();
        break;
      case "back":
        // Whatever was on screen before this one — which is the tab it was
        // opened from, unless it was opened from somewhere else.
        this._navClose();
        break;
      case "open-activity":
        this._navPush();
        this._push = { screen: "activity", key };
        this._notice = null;
        this._render();
        break;
      case "open-device":
        this._navPush();
        this._push = { screen: "device", key };
        this._notice = null;
        this._render();
        break;
      case "open-lights":
        this._navPush();
        this._push = { screen: "lights" };
        this._notice = null;
        this._render();
        break;
      case "open-sound-profiles":
        this._navPush();
        this._push = { screen: "sound-profiles" };
        this._notice = null;
        this._render();
        break;
      case "sp-add":
        this._editSoundProfiles((list) => {
          const newKey = panelHelpers.uniqueSoundProfileKey(
            this._document,
            "profil"
          );
          list.push({
            key: newKey,
            name: "Neues Profil",
            icon: "mdi:tune-variant",
            preset: "",
            upmixer: "",
            volume: -40,
            max_db: "",
            sticky: false,
          });
        });
        break;
      case "sp-remove": {
        const list = panelHelpers.soundProfiles(this._document);
        const item = list[Number(key)];
        if (!item) break;
        const refs = Object.entries(this._document.activities || {})
          .filter(([, act]) => act.sound_profile === item.key)
          .map(([actKey, act]) => act.name || actKey);
        if (refs.length) {
          this._navPush();
          this._dialog = {
            kind: "delete-sound-profile",
            key: item.key,
            name: item.name || item.key,
            refs,
          };
          this._render();
        } else {
          this._editSoundProfiles((items) => {
            items.splice(Number(key), 1);
          });
        }
        break;
      }
      case "sp-sticky":
        this._editSoundProfiles((list) => {
          const item = list[Number(key)];
          if (item) item.sticky = !item.sticky;
        });
        break;
      case "sp-up":
      case "sp-down":
        this._editSoundProfiles((list) => {
          const from = Number(key);
          const to = act === "sp-up" ? from - 1 : from + 1;
          if (to < 0 || to >= list.length) return;
          const [moved] = list.splice(from, 1);
          list.splice(to, 0, moved);
        });
        break;
      case "light-area-toggle":
        this._editLights((panel) => {
          const at = panel.exclude.indexOf(key);
          if (at === -1) panel.exclude.push(key);
          else panel.exclude.splice(at, 1);
        });
        break;
      case "light-add":
        this._editLights((panel) => panel.controls.push({ entity: "" }));
        break;
      case "light-remove":
        this._editLights((panel) => panel.controls.splice(Number(key), 1));
        break;
      case "light-up":
      case "light-down":
        this._editLights((panel) => {
          const from = Number(key);
          const to = act === "light-up" ? from - 1 : from + 1;
          if (to < 0 || to >= panel.controls.length) return;
          const [moved] = panel.controls.splice(from, 1);
          panel.controls.splice(to, 0, moved);
        });
        break;
      case "open-log":
        this._navPush();
        this._push = { screen: "log" };
        this._notice = null;
        this._loadLog();
        this._render();
        break;
      case "open-raw":
        this._navPush();
        this._push = { screen: "raw" };
        this._notice = null;
        this._rawText = JSON.stringify(this._document, null, 2);
        this._render();
        break;
      case "open-demo":
        this._navPush();
        this._push = { screen: "demo" };
        this._notice = null;
        this._demo = null;
        this._render();
        await this._loadDemo();
        break;
      case "demo-save-settings":
        try {
          const result = await this._ws({
            type: "kino/demo/settings",
            settings: this._demoSettings || {},
          });
          this._demoSettings = { ...result.settings };
          this._notify("ok", "Demo-Einstellungen gespeichert.");
        } catch (err) {
          this._notify("error", err.message);
        }
        this._render();
        break;
      case "demo-copy":
        await navigator.clipboard
          .writeText(this._demoRawText)
          .then(() => this._notify("ok", "In die Zwischenablage kopiert."))
          .catch(() => this._notify("error", "Kopieren nicht möglich."));
        break;
      case "demo-import":
        // Replacing every clip and showcase is worth one question (F14).
        try {
          JSON.parse(this._demoRawText);
        } catch (err) {
          this._notify("error", `Kein gültiges JSON: ${err.message}`);
          break;
        }
        this._navPush();
        this._dialog = { kind: "demo-import" };
        this._render();
        break;
      case "save":
        await this._save();
        break;
      case "revert":
        this._revert();
        break;
      case "add-activity":
        this._navPush();
        this._dialog = { kind: "add-activity" };
        this._render();
        break;
      case "add-device":
        this._navPush();
        this._addType = null;
        this._push = { screen: "add-device" };
        this._notice = null;
        this._render();
        break;
      case "pick-device-type":
        // An empty key is the "andere Art" reset back to the type chooser.
        this._addType = key || null;
        this._render();
        break;
      case "add-ha-device": {
        const type = (this._meta.deviceTypes || []).find(
          (t) => t.type === this._addType
        );
        const haDevice = (this._meta.haDevices || []).find((d) => d.id === key);
        if (!type || !haDevice) {
          this._notify("error", "Gerät nicht gefunden.");
          break;
        }
        const newKey = panelHelpers.uniqueDeviceKey(
          this._document,
          haDevice.name || type.label || type.type
        );
        this._document.devices = this._document.devices || {};
        this._document.devices[newKey] = {
          driver: type.driver,
          name: haDevice.name || type.label,
          entities: panelHelpers.wireDevice(type, haDevice),
        };
        // Straight into the editor — a new device is created to be checked
        // over and its open roles finished.
        this._navPush();
        this._push = { screen: "device", key: newKey };
        this._scheduleValidate();
        this._notify("ok", "Gerät angelegt — wirksam nach dem Speichern.");
        this._render();
        break;
      }
      case "delete-device":
        this._navPush();
        this._dialog = { kind: "delete-device", key };
        this._render();
        break;
      case "duplicate-activity": {
        const source = this._document.activities[key];
        const newKey = panelHelpers.uniqueKey(this._document, `${key}_kopie`);
        this._document.activities[newKey] = panelHelpers.clone(source);
        this._document.activities[newKey].name = `${source.name || key} (Kopie)`;
        // Straight into the copy — duplicated to be changed.
        this._navPush();
        this._push = { screen: "activity", key: newKey };
        this._scheduleValidate();
        this._notify("ok", "Aktivität dupliziert — wirksam nach dem Speichern.");
        break;
      }
      case "delete-activity":
        this._navPush();
        this._dialog = { kind: "delete-activity", key };
        this._render();
        break;
      case "toggle-device": {
        const requirement = panelHelpers.requirement(
          this._document,
          activity,
          device
        );
        const on = requirement.present && requirement.power;
        panelHelpers.setRequirement(this._document, activity, device, {
          present: !on,
          power: !on,
          settings: {},
        });
        this._scheduleValidate();
        this._render();
        break;
      }
      case "dialog-cancel":
        this._navClose();
        break;
      case "dialog-noop":
        break;
      case "dialog-confirm":
        await this._confirmDialog();
        break;
      case "dry-run":
        await this._dryRun(key);
        break;
      case "reload-board":
        await this._loadBoard();
        break;
      case "reload-log":
        await this._loadLog();
        break;
      case "device-test":
        await this._deviceTest(key, mode);
        break;
      case "reset-durations":
        this._navPush();
        this._dialog = { kind: "reset-durations", key: key || null };
        this._render();
        break;
      case "path-map-add":
        this._pathMap(key)[""] = "";
        this._scheduleValidate();
        this._render();
        break;
      case "path-map-remove":
        delete this._pathMap(key)[mode];
        this._scheduleValidate();
        this._render();
        break;
      case "copy-raw":
        await navigator.clipboard
          .writeText(this._rawText || JSON.stringify(this._document, null, 2))
          .then(() => this._notify("ok", "In die Zwischenablage kopiert."))
          .catch(() => this._notify("error", "Kopieren nicht möglich."));
        break;
      case "apply-raw": {
        try {
          this._document = JSON.parse(this._rawText);
          this._notify("ok", "Übernommen — wirksam nach dem Speichern.");
          this._scheduleValidate();
        } catch (err) {
          this._notify("error", `Kein gültiges JSON: ${err.message}`);
        }
        break;
      }
      default:
        break;
    }
  }

  /**
   * Change the light row and put it straight back into the document.
   *
   * Read-modify-write rather than editing in place: the document may hold
   * the short-hand form, and normalising once here keeps every caller from
   * having to know about it.
   */
  _editLights(mutate) {
    const panel = panelHelpers.lightPanel(this._document);
    mutate(panel);
    panelHelpers.setLightPanel(this._document, panel);
    this._scheduleValidate();
    this._render();
  }

  _editSoundProfiles(mutate) {
    const list = panelHelpers.soundProfiles(this._document);
    mutate(list);
    panelHelpers.setSoundProfiles(this._document, list);
    this._scheduleValidate();
    this._render();
  }

  /** The live `path_map` object for a device, created on first use. */
  _pathMap(deviceKey) {
    const device = this._document.devices[deviceKey];
    device.options = device.options || {};
    device.options.path_map = device.options.path_map || {};
    return device.options.path_map;
  }

  _onChange(event) {
    const el = event.target;
    const { field, activity, device, setting, role, key } = el.dataset;
    if (!field || field === "raw" || field === "dialog-input") return;
    if (field.startsWith("demo-")) {
      // Demo settings are their own store, saved by their own button — they
      // never make the configuration document dirty.
      if (field === "demo-raw") return;
      const name = field.slice(5);
      this._demoSettings = {
        ...(this._demoSettings || {}),
        [name]:
          el.type === "checkbox" ? el.checked : Number(el.value),
      };
      return;
    }
    const doc = this._document;

    switch (field) {
      case "path-map-from": {
        // Renaming the key has to preserve order and value, so rebuild the
        // object rather than delete-and-append.
        const map = this._pathMap(device);
        const rebuilt = {};
        for (const [from, to] of Object.entries(map)) {
          if (from === key) {
            if (el.value) rebuilt[el.value] = to;
          } else {
            rebuilt[from] = to;
          }
        }
        doc.devices[device].options.path_map = rebuilt;
        break;
      }
      case "path-map-to":
        this._pathMap(device)[key] = el.value;
        break;
      case "activity-name":
        doc.activities[activity].name = el.value;
        break;
      case "control-class":
        doc.activities[activity].control_class = el.value;
        break;
      case "media":
        if (el.value) doc.activities[activity].media = el.value;
        else delete doc.activities[activity].media;
        break;
      case "light-scene":
        if (el.value) doc.activities[activity].light_scene = el.value;
        else delete doc.activities[activity].light_scene;
        break;
      case "activity-sound-profile":
        if (el.value) doc.activities[activity].sound_profile = el.value;
        else delete doc.activities[activity].sound_profile;
        break;
      case "sp-key": {
        const list = panelHelpers.soundProfiles(doc);
        const item = list[Number(key)];
        if (!item) break;
        const next = panelHelpers.slugify(el.value);
        if (!next || next === item.key) {
          this._render();
          return;
        }
        const unique = panelHelpers.uniqueSoundProfileKey(doc, next);
        panelHelpers.renameSoundProfileKey(doc, item.key, unique);
        break;
      }
      case "sp-name":
      case "sp-icon":
      case "sp-preset":
      case "sp-upmixer":
      case "sp-volume":
      case "sp-max-db": {
        const list = panelHelpers.soundProfiles(doc);
        const item = list[Number(key)];
        if (!item) break;
        const prop = field === "sp-max-db" ? "max_db" : field.slice(3);
        item[prop] = el.value;
        panelHelpers.setSoundProfiles(doc, list);
        break;
      }
      case "icon":
        if (el.value) doc.activities[activity].icon = el.value;
        else delete doc.activities[activity].icon;
        break;
      case "light-title":
      case "light-position":
      case "light-area":
      case "light-entity":
      case "light-name":
      case "light-icon": {
        const panel = panelHelpers.lightPanel(doc);
        if (field === "light-title") panel.title = el.value;
        else if (field === "light-position") panel.position = el.value;
        else if (field === "light-area") {
          panel.area = el.value;
          // Exclusions belong to the area that was left behind.
          if (!el.value) panel.exclude = [];
        }
        else {
          const control = panel.controls[Number(key)];
          if (!control) break;
          const name = field.slice("light-".length);
          if (el.value) control[name] = el.value;
          else delete control[name];
        }
        panelHelpers.setLightPanel(doc, panel);
        break;
      }
      case "device-setting": {
        const requirement = panelHelpers.requirement(doc, activity, device);
        const value =
          el.type === "number" && el.value !== "" ? Number(el.value) : el.value;
        requirement.settings[setting] = value;
        if (value === "" || value == null) delete requirement.settings[setting];
        panelHelpers.setRequirement(doc, activity, device, requirement);
        break;
      }
      case "device-driver":
        doc.devices[device].driver = el.value;
        break;
      case "device-name":
        doc.devices[device].name = el.value;
        break;
      case "device-entity": {
        const target = doc.devices[device];
        target.entities = target.entities || {};
        if (el.value) target.entities[role] = el.value;
        else delete target.entities[role];
        break;
      }
      case "device-number":
        doc.devices[device][key] = Number(el.value);
        break;
      case "activity-key": {
        // The key is the id, not the name: slugify it, keep it unique, and
        // carry its references (off_activity, the open screen) along.
        const next = panelHelpers.slugify(el.value);
        if (!next || next === activity) {
          this._render();
          return;
        }
        const unique = panelHelpers.uniqueKey(doc, next);
        panelHelpers.renameActivityKey(doc, activity, unique);
        if (this._push?.screen === "activity" && this._push.key === activity) {
          this._push.key = unique;
        }
        break;
      }
      case "device-key": {
        const next = panelHelpers.slugify(el.value);
        if (!next || next === device) {
          this._render();
          return;
        }
        const unique = panelHelpers.uniqueDeviceKey(doc, next);
        panelHelpers.renameDeviceKey(doc, device, unique);
        if (this._push?.screen === "device" && this._push.key === device) {
          this._push.key = unique;
        }
        break;
      }
      default:
        return;
    }
    this._scheduleValidate();
    this._render();
  }
}

if (typeof customElements !== "undefined" && !customElements.get("kino-panel")) {
  customElements.define("kino-panel", KinoPanel);
}

if (typeof window !== "undefined") {
  console.info(
    `%c KINO-PANEL %c ${PANEL_VERSION} `,
    "background:#c8952c;color:#111;font-weight:700",
    ""
  );
}

export { KinoPanel };
