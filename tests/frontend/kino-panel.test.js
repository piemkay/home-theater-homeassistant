/**
 * Panel logic tests.
 *
 * The matrix editor reads and writes the config *document*, so these cover
 * the round-trip: a cell edited in the UI must produce a document the schema
 * still accepts, in the same inline shape a hand-written file uses.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  panelHelpers,
  KinoPanel,
} from "../../custom_components/kino/www/kino-panel.js";

const DOC = () => ({
  version: 1,
  settings: { off_activity: "aus" },
  devices: {
    barco: { driver: "barco", name: "Beamer", entities: {} },
    trinnov: { driver: "trinnov", name: "Trinnov", entities: {} },
    madvr: { driver: "madvr", name: "madVR", entities: {} },
  },
  activities: {
    aus: { name: "Aus", control_class: "off", devices: {} },
    film: {
      name: "Bibliothek",
      control_class: "full",
      devices: {
        barco: { power: true, profile: "HDR 260 HDMI" },
        trinnov: { power: true, source: "zidoo", volume: -30.0 },
      },
    },
    netflix: {
      name: "Streaming",
      control_class: "handoff",
      devices: { trinnov: { power: true, settings: { source: "shield" } } },
    },
  },
});

describe("requirement", () => {
  test("reads inline settings", () => {
    const req = panelHelpers.requirement(DOC(), "film", "barco");
    assert.equal(req.present, true);
    assert.equal(req.power, true);
    assert.deepEqual(req.settings, { profile: "HDR 260 HDMI" });
  });

  test("reads nested settings identically", () => {
    const req = panelHelpers.requirement(DOC(), "netflix", "trinnov");
    assert.deepEqual(req.settings, { source: "shield" });
  });

  test("an absent device is absent, not off-with-settings", () => {
    const req = panelHelpers.requirement(DOC(), "film", "madvr");
    assert.equal(req.present, false);
    assert.deepEqual(req.settings, {});
  });

  test("power: false is respected", () => {
    const doc = DOC();
    doc.activities.film.devices.madvr = { power: false };
    assert.equal(panelHelpers.requirement(doc, "film", "madvr").power, false);
  });
});

describe("setRequirement", () => {
  test("writes the inline shape a hand-written file uses", () => {
    const doc = DOC();
    panelHelpers.setRequirement(doc, "film", "madvr", {
      present: true,
      power: true,
      settings: { profile: 1 },
    });
    assert.deepEqual(doc.activities.film.devices.madvr, {
      power: true,
      profile: 1,
    });
  });

  test("unchecking a device removes it entirely", () => {
    const doc = DOC();
    panelHelpers.setRequirement(doc, "film", "barco", {
      present: false,
      power: false,
      settings: {},
    });
    assert.equal("barco" in doc.activities.film.devices, false);
  });

  test("empty values are dropped rather than written as blanks", () => {
    const doc = DOC();
    panelHelpers.setRequirement(doc, "film", "madvr", {
      present: true,
      power: true,
      settings: { profile: "", other: null },
    });
    assert.deepEqual(doc.activities.film.devices.madvr, { power: true });
  });

  test("round-trips through requirement unchanged", () => {
    const doc = DOC();
    const before = panelHelpers.requirement(doc, "film", "trinnov");
    panelHelpers.setRequirement(doc, "film", "trinnov", before);
    const after = panelHelpers.requirement(doc, "film", "trinnov");
    assert.deepEqual(after.settings, before.settings);
    assert.equal(after.power, before.power);
  });

  test("normalises a nested-settings activity into the inline shape", () => {
    const doc = DOC();
    const req = panelHelpers.requirement(doc, "netflix", "trinnov");
    panelHelpers.setRequirement(doc, "netflix", "trinnov", req);
    assert.deepEqual(doc.activities.netflix.devices.trinnov, {
      power: true,
      source: "shield",
    });
  });
});

describe("slugify / uniqueKey", () => {
  test("makes a usable config key from a German name", () => {
    assert.equal(panelHelpers.slugify("Musik"), "musik");
    assert.equal(panelHelpers.slugify("Große Küche"), "grosse_kueche");
    assert.equal(panelHelpers.slugify("Film & Serien"), "film_serien");
    assert.equal(panelHelpers.slugify("   "), "aktivitaet");
  });

  test("never collides with an existing activity", () => {
    const doc = DOC();
    assert.equal(panelHelpers.uniqueKey(doc, "musik"), "musik");
    assert.equal(panelHelpers.uniqueKey(doc, "film"), "film_2");
    doc.activities.film_2 = {};
    assert.equal(panelHelpers.uniqueKey(doc, "film"), "film_3");
  });
});

describe("adding and removing devices (FR-135)", () => {
  // Two types that between them exercise the clean case and the ambiguous one.
  const APPLETV = {
    type: "appletv",
    driver: "generic",
    roles: [
      { role: "media_player", domains: ["media_player"], required: true },
      { role: "power", domains: ["switch", "remote", "media_player"], required: false },
    ],
  };
  const TRINNOV = {
    type: "trinnov",
    driver: "trinnov",
    roles: [
      { role: "power", domains: ["remote", "switch"], required: true },
      { role: "media_player", domains: ["media_player"], required: true },
      { role: "source", domains: ["select"], required: false },
      { role: "preset", domains: ["select"], required: false },
      { role: "upmixer", domains: ["select"], required: false },
    ],
  };

  test("a clean device wires each role to the one entity that fits", () => {
    const device = {
      id: "dev1",
      name: "Apple TV",
      entities: [
        { id: "media_player.appletv", domain: "media_player", name: "appletv" },
        { id: "remote.appletv", domain: "remote", name: "appletv" },
        { id: "binary_sensor.appletv_keyboard_focus", domain: "binary_sensor", name: "x" },
      ],
    };
    const wired = panelHelpers.wireDevice(APPLETV, device);
    // power prefers the remote over the media_player, by domain order.
    assert.deepEqual(wired, {
      media_player: "media_player.appletv",
      power: "remote.appletv",
    });
  });

  test("the role name breaks ties when several entities share a domain", () => {
    const device = {
      id: "dev2",
      name: "Trinnov",
      entities: [
        { id: "remote.trinnov", domain: "remote", name: "Trinnov" },
        { id: "media_player.trinnov", domain: "media_player", name: "Trinnov" },
        { id: "select.trinnov_source", domain: "select", name: "Source" },
        { id: "select.trinnov_preset", domain: "select", name: "Preset" },
        { id: "select.trinnov_upmixer", domain: "select", name: "Upmixer" },
      ],
    };
    const wired = panelHelpers.wireDevice(TRINNOV, device);
    assert.equal(wired.source, "select.trinnov_source");
    assert.equal(wired.preset, "select.trinnov_preset");
    assert.equal(wired.upmixer, "select.trinnov_upmixer");
    assert.equal(wired.power, "remote.trinnov");
  });

  test("an ambiguous optional role is left blank, never guessed", () => {
    const device = {
      id: "dev3",
      name: "Trinnov",
      entities: [
        { id: "remote.t", domain: "remote", name: "T" },
        { id: "media_player.t", domain: "media_player", name: "T" },
        // Two selects that name no role: source/preset/upmixer stay empty.
        { id: "select.t_one", domain: "select", name: "One" },
        { id: "select.t_two", domain: "select", name: "Two" },
      ],
    };
    const wired = panelHelpers.wireDevice(TRINNOV, device);
    assert.equal(wired.power, "remote.t");
    assert.equal(wired.media_player, "media_player.t");
    assert.ok(!("source" in wired));
    assert.ok(!("preset" in wired));
  });

  test("a device key never collides with an existing one", () => {
    const doc = DOC();
    doc.devices.appletv = { driver: "generic" };
    assert.equal(panelHelpers.uniqueDeviceKey(doc, "Apple TV"), "apple_tv");
    assert.equal(panelHelpers.uniqueDeviceKey(doc, "appletv"), "appletv_2");
  });

  test("removing a device strips it from every activity too", () => {
    const doc = DOC();
    assert.ok(doc.devices.trinnov);
    assert.ok(doc.activities.film.devices.trinnov);
    assert.ok(doc.activities.netflix.devices.trinnov);
    panelHelpers.removeDevice(doc, "trinnov");
    assert.ok(!doc.devices.trinnov);
    assert.ok(!doc.activities.film.devices.trinnov);
    assert.ok(!doc.activities.netflix.devices.trinnov);
    // Other devices are untouched.
    assert.ok(doc.devices.barco);
  });
});

describe("renaming keys (FR-115)", () => {
  test("renameObjectKey keeps every key's position", () => {
    const out = panelHelpers.renameObjectKey({ a: 1, b: 2, c: 3 }, "b", "x");
    assert.deepEqual(Object.keys(out), ["a", "x", "c"]);
    assert.equal(out.x, 2);
  });

  test("renaming an activity key moves off_activity with it", () => {
    const doc = DOC();
    doc.settings.off_activity = "netflix";
    panelHelpers.renameActivityKey(doc, "netflix", "shield");
    assert.ok(doc.activities.shield);
    assert.ok(!doc.activities.netflix);
    assert.equal(doc.settings.off_activity, "shield");
    // Order is preserved: aus, film, shield.
    assert.deepEqual(Object.keys(doc.activities), ["aus", "film", "shield"]);
  });

  test("renaming a device key rewrites it in every activity", () => {
    const doc = DOC();
    assert.ok(doc.activities.film.devices.trinnov);
    assert.ok(doc.activities.netflix.devices.trinnov);
    panelHelpers.renameDeviceKey(doc, "trinnov", "processor");
    assert.ok(doc.devices.processor);
    assert.ok(!doc.devices.trinnov);
    assert.ok(doc.activities.film.devices.processor);
    assert.ok(!doc.activities.film.devices.trinnov);
    // The whole requirement survives the move, nested settings and all.
    assert.deepEqual(doc.activities.netflix.devices.processor, {
      power: true,
      settings: { source: "shield" },
    });
    // An activity that never used it is untouched.
    assert.deepEqual(doc.activities.aus.devices, {});
  });

  test("renaming to the same key is a no-op", () => {
    const doc = DOC();
    const before = JSON.stringify(doc);
    panelHelpers.renameActivityKey(doc, "film", "film");
    panelHelpers.renameDeviceKey(doc, "barco", "barco");
    assert.equal(JSON.stringify(doc), before);
  });
});

describe("errorsByPath", () => {
  test("groups validation errors by the thing they belong to", () => {
    const grouped = panelHelpers.errorsByPath([
      { path: "activities.film.light_scene", message: "a" },
      { path: "activities.film.devices.x", message: "b" },
      { path: "devices.barco.driver", message: "c" },
    ]);
    assert.equal(grouped["activities.film"].length, 2);
    assert.equal(grouped["devices.barco"].length, 1);
  });

  test("survives an empty list", () => {
    assert.deepEqual(panelHelpers.errorsByPath(undefined), {});
  });
});

describe("settingMatches", () => {
  test("compares numbers numerically", () => {
    assert.equal(panelHelpers.settingMatches("-30.0", -30), true);
    assert.equal(panelHelpers.settingMatches("-35.0", -30), false);
  });

  test("compares strings exactly", () => {
    assert.equal(panelHelpers.settingMatches("zidoo", "zidoo"), true);
    assert.equal(panelHelpers.settingMatches("shield", "zidoo"), false);
  });

  test("an unreported value never counts as matching", () => {
    assert.equal(panelHelpers.settingMatches(null, "zidoo"), false);
    assert.equal(panelHelpers.settingMatches(undefined, 1), false);
  });

  test("nothing expected means nothing to disagree with", () => {
    assert.equal(panelHelpers.settingMatches(null, null), true);
  });
});

describe("formatDuration", () => {
  test("seconds below a minute", () => {
    assert.equal(panelHelpers.formatDuration(2.34), "2.3 s");
  });

  test("minutes above one", () => {
    assert.equal(panelHelpers.formatDuration(112), "1:52 min");
    assert.equal(panelHelpers.formatDuration(492), "8:12 min");
  });

  test("missing values are not rendered as zero", () => {
    assert.equal(panelHelpers.formatDuration(null), "—");
  });
});

describe("powerColor", () => {
  test("ready wins over the raw power value", () => {
    assert.equal(panelHelpers.powerColor("on", true), "var(--kino-teal)");
    assert.equal(panelHelpers.powerColor("transitioning", false), "var(--kino-gold)");
    assert.equal(panelHelpers.powerColor("unavailable", false), "var(--kino-red)");
    assert.equal(panelHelpers.powerColor("off", false), "var(--kino-text3)");
  });
});

describe("actionLabel", () => {
  test("translates planner verbs", () => {
    assert.equal(panelHelpers.actionLabel("start"), "starten");
    assert.equal(panelHelpers.actionLabel("reconfigure"), "umkonfigurieren");
    assert.equal(panelHelpers.actionLabel("keep"), "behalten");
    assert.equal(panelHelpers.actionLabel("weird"), "weird");
  });
});

describe("names, never keys (F7)", () => {
  const doc = {
    activities: { film: { name: "Bibliothek" }, aus: { name: "Aus" } },
    devices: { barco: { name: "Beamer" } },
  };

  test("activity and device keys resolve to their display names", () => {
    assert.equal(panelHelpers.activityName(doc, "film"), "Bibliothek");
    assert.equal(panelHelpers.deviceName(doc, "barco"), "Beamer");
  });

  test("unknown or absent keys degrade gracefully", () => {
    assert.equal(panelHelpers.activityName(doc, "gone"), "gone");
    assert.equal(panelHelpers.activityName(doc, null), "—");
    assert.equal(panelHelpers.deviceName({}, "barco"), "barco");
  });
});

describe("countLabel (F8)", () => {
  test("no more '1 Messungen'", () => {
    assert.equal(panelHelpers.countLabel(1, "Messung", "Messungen"), "1 Messung");
    assert.equal(panelHelpers.countLabel(12, "Messung", "Messungen"), "12 Messungen");
    assert.equal(panelHelpers.countLabel(0, "Messung", "Messungen"), "0 Messungen");
  });
});

describe("planSummary (F7/F8)", () => {
  const names = { zidoo: "Zidoo", shield: "Shield", trinnov: "Trinnov" };

  test("groups actions by verb, with display names", () => {
    const actions = [
      { device: "shield", kind: "start" },
      { device: "zidoo", kind: "stop" },
      { device: "trinnov", kind: "reconfigure" },
    ];
    assert.equal(
      panelHelpers.planSummary(actions, (key) => names[key]),
      "stoppen: Zidoo · starten: Shield · umkonfigurieren: Trinnov"
    );
  });

  test("an empty plan says so in German", () => {
    assert.equal(panelHelpers.planSummary([], () => ""), "nichts zu tun");
  });
});

describe("panel escaping", () => {
  test("entity ids and names cannot inject markup", () => {
    const panel = Object.create(KinoPanel.prototype);
    assert.equal(panel._esc('<script>x</script>'), "&lt;script&gt;x&lt;/script&gt;");
    assert.equal(panel._esc(null), "");
  });
});

describe("entityOptions", () => {
  const catalogue = {
    switch: [
      { id: "switch.hodr_cs_power", name: "Hodr CS Power" },
      { id: "switch.kettle", name: "Wasserkocher" },
    ],
    sensor: [{ id: "sensor.hodr_cs_state", name: "Hodr CS State" }],
    remote: [{ id: "remote.uhd8000", name: "Zidoo" }],
  };

  test("a role only ever offers entities of the domains it accepts", () => {
    const options = panelHelpers.entityOptions(catalogue, ["switch", "remote"]);
    assert.deepEqual(
      options.map((o) => o.id),
      ["switch.hodr_cs_power", "switch.kettle", "remote.uhd8000"]
    );
  });

  test("a driver that names no domain gets everything rather than nothing", () => {
    const options = panelHelpers.entityOptions(catalogue, []);
    assert.equal(options.length, 4);
  });

  test("friendly names survive, because that is what you search by", () => {
    const [first] = panelHelpers.entityOptions(catalogue, ["sensor"]);
    assert.equal(first.name, "Hodr CS State");
  });

  test("a plain list of ids from an older backend still works", () => {
    const options = panelHelpers.entityOptions({ scene: ["scene.dark"] }, ["scene"]);
    assert.deepEqual(options, [{ id: "scene.dark", name: "scene.dark" }]);
  });

  test("an unknown domain contributes nothing instead of throwing", () => {
    assert.deepEqual(panelHelpers.entityOptions(catalogue, ["light"]), []);
    assert.deepEqual(panelHelpers.entityOptions(undefined, ["switch"]), []);
  });
});

describe("going back in the panel", () => {
  const navPanel = () => {
    const panel = Object.create(KinoPanel.prototype);
    panel._tab = "activities";
    panel._push = null;
    panel._dialog = null;
    panel._notice = null;
    panel._nav = [];
    panel._browserTokens = [];
    panel._navToken = 0;
    panel._skipPop = 0;
    panel._render = () => {};
    panel._loadBoard = () => {};
    return panel;
  };

  test("a detail screen closes back onto the tab it was opened from", () => {
    const p = navPanel();
    p._tab = "devices";
    p._navPush();
    p._push = { screen: "device", key: "barco" };
    p._navClose();
    assert.equal(p._tab, "devices");
    assert.equal(p._push, null);
  });

  test("a tab switch is a step back, not a dead end", () => {
    const p = navPanel();
    p._navPush();
    p._tab = "board";
    p._navPush();
    p._tab = "more";
    p._navClose();
    assert.equal(p._tab, "board");
    p._navClose();
    assert.equal(p._tab, "activities");
  });

  test("a screen reached from another screen closes back onto that one", () => {
    // The log is opened from "more"; the raw editor from the log's screen.
    const p = navPanel();
    p._tab = "more";
    p._navPush();
    p._push = { screen: "log" };
    p._navPush();
    p._push = { screen: "raw" };
    p._navClose();
    assert.deepEqual(p._push, { screen: "log" });
    p._navClose();
    assert.equal(p._push, null);
    assert.equal(p._tab, "more");
  });

  test("a dialog is dismissed by the same step", () => {
    const p = navPanel();
    p._tab = "activities";
    p._navPush();
    p._dialog = { kind: "delete-activity", key: "film" };
    p._navClose();
    assert.equal(p._dialog, null);
  });

  test("an answered dialog is not re-opened by going back", () => {
    const p = navPanel();
    p._navPush();
    p._dialog = { kind: "add-activity" };
    // What _confirmDialog does: close it, then drop the step into it.
    p._dialog = null;
    p._navDrop();
    assert.equal(p._navBack(), false);
  });

  test("the first screen falls back rather than going nowhere", () => {
    const p = navPanel();
    p._push = { screen: "log" };
    p._navClose();
    assert.equal(p._push, null);
    assert.equal(p._tab, "activities");
  });
});

describe("the light row editor", () => {
  const lightPanel = () => {
    const panel = Object.create(KinoPanel.prototype);
    panel._document = DOC();
    panel._render = () => {};
    panel._scheduleValidate = () => {};
    return panel;
  };

  test("a hand-written short-hand list is understood", () => {
    const doc = DOC();
    doc.settings.lights = ["scene.dark", { entity: "light.spots", name: "Spots" }];
    const panel = panelHelpers.lightPanel(doc);
    assert.equal(panel.position, "below");
    assert.equal(panel.title, "Licht");
    assert.deepEqual(panel.controls, [
      { entity: "scene.dark" },
      { entity: "light.spots", name: "Spots" },
    ]);
  });

  test("an entry with nothing to say about it stays a bare entity", () => {
    const doc = DOC();
    panelHelpers.setLightPanel(doc, {
      title: "Licht",
      position: "below",
      controls: [{ entity: "scene.dark" }, { entity: "light.spots", icon: "mdi:lamp" }],
    });
    assert.deepEqual(doc.settings.lights, {
      controls: ["scene.dark", { entity: "light.spots", icon: "mdi:lamp" }],
    });
  });

  test("the defaults are not written into the document", () => {
    const doc = DOC();
    panelHelpers.setLightPanel(doc, { title: "Licht", position: "below", controls: [] });
    assert.equal("lights" in doc.settings, false);
  });

  test("anything the card needs to know is written", () => {
    const doc = DOC();
    panelHelpers.setLightPanel(doc, {
      title: "Beleuchtung",
      position: "above",
      controls: [{ entity: "scene.dark" }],
    });
    assert.deepEqual(doc.settings.lights, {
      controls: ["scene.dark"],
      title: "Beleuchtung",
      position: "above",
    });
  });

  test("adding, reordering and removing survive the round trip", () => {
    const p = lightPanel();
    p._editLights((panel) => panel.controls.push({ entity: "scene.dark" }));
    p._editLights((panel) => panel.controls.push({ entity: "light.spots" }));
    assert.deepEqual(p._document.settings.lights.controls, [
      "scene.dark",
      "light.spots",
    ]);

    // The order in the document is the order on the card.
    p._onClick({
      target: { closest: () => ({ dataset: { act: "light-up", key: "1" } }) },
    });
    assert.deepEqual(p._document.settings.lights.controls, [
      "light.spots",
      "scene.dark",
    ]);

    p._onClick({
      target: { closest: () => ({ dataset: { act: "light-remove", key: "0" } }) },
    });
    assert.deepEqual(p._document.settings.lights.controls, ["scene.dark"]);
  });

  test("the top entry cannot be moved off the top", () => {
    const p = lightPanel();
    p._document.settings.lights = ["scene.dark", "light.spots"];
    p._onClick({
      target: { closest: () => ({ dataset: { act: "light-up", key: "0" } }) },
    });
    assert.deepEqual(p._document.settings.lights.controls, [
      "scene.dark",
      "light.spots",
    ]);
  });

  test("a label typed into a row lands on that row", () => {
    const p = lightPanel();
    p._document.settings.lights = ["scene.dark", "light.spots"];
    p._onChange({
      target: { dataset: { field: "light-name", key: "1" }, value: "Spots" },
    });
    assert.deepEqual(p._document.settings.lights.controls, [
      "scene.dark",
      { entity: "light.spots", name: "Spots" },
    ]);
    // Cleared again, the entry falls back to the entity's own name.
    p._onChange({
      target: { dataset: { field: "light-name", key: "1" }, value: "" },
    });
    assert.deepEqual(p._document.settings.lights.controls, [
      "scene.dark",
      "light.spots",
    ]);
  });

  test("the position is a document change like any other", () => {
    const p = lightPanel();
    p._document.settings.lights = ["scene.dark"];
    p._onChange({
      target: { dataset: { field: "light-position" }, value: "above" },
    });
    assert.equal(p._document.settings.lights.position, "above");
  });
  test("an area is the whole configuration, and is what gets written", () => {
    const doc = DOC();
    panelHelpers.setLightPanel(doc, {
      area: "kino",
      exclude: [],
      title: "Licht",
      position: "below",
      controls: [],
    });
    assert.deepEqual(doc.settings.lights, { area: "kino" });
  });

  test("exclusions are written sorted, so the file does not churn", () => {
    const doc = DOC();
    panelHelpers.setLightPanel(doc, {
      area: "kino",
      exclude: ["light.z_main", "light.a_main"],
      title: "Licht",
      position: "below",
      controls: [],
    });
    assert.deepEqual(doc.settings.lights.exclude, ["light.a_main", "light.z_main"]);
  });

  test("an area document round-trips through the editor unchanged", () => {
    const doc = DOC();
    doc.settings.lights = {
      area: "kino",
      exclude: ["light.remote_backlight"],
      controls: [{ entity: "scene.dark", name: "Dunkel" }],
    };
    const read = panelHelpers.lightPanel(doc);
    assert.equal(read.area, "kino");
    assert.deepEqual(read.exclude, ["light.remote_backlight"]);
    panelHelpers.setLightPanel(doc, read);
    assert.deepEqual(doc.settings.lights, {
      area: "kino",
      exclude: ["light.remote_backlight"],
      controls: [{ entity: "scene.dark", name: "Dunkel" }],
    });
  });

  test("a document with no area at all is still written without one", () => {
    const doc = DOC();
    panelHelpers.setLightPanel(doc, {
      area: "",
      exclude: [],
      title: "Licht",
      position: "below",
      controls: [{ entity: "scene.dark" }],
    });
    assert.deepEqual(doc.settings.lights, { controls: ["scene.dark"] });
  });

  /** An area holds far more than a light card wants; the toggle is the cure. */
  test("hiding an entity from the area writes it to exclude, and back", () => {
    const p = lightPanel();
    p._meta = {
      areas: [{ id: "kino", name: "Kino" }],
      entities: {
        light: [
          { id: "light.spots", name: "Spots", area: "kino" },
          { id: "light.remote", name: "Remote Backlight", area: "kino" },
          { id: "light.hall", name: "Flur", area: "flur" },
        ],
        scene: [{ id: "scene.dark", name: "Dark", area: "kino" }],
      },
    };
    p._document.settings.lights = { area: "kino" };

    // Only the area's own lights and scenes, by name.
    assert.deepEqual(
      p._areaEntities("kino").map((e) => e.id),
      ["scene.dark", "light.remote", "light.spots"]
    );

    const click = (act, key) =>
      p._onClick({ target: { closest: () => ({ dataset: { act, key } }) } });

    click("light-area-toggle", "light.remote");
    assert.deepEqual(p._document.settings.lights.exclude, ["light.remote"]);
    click("light-area-toggle", "light.remote");
    assert.equal(p._document.settings.lights.exclude, undefined);
  });

  /**
   * A scene and a lamp are two different things on the card, so one
   * alphabetical pile of entities reads as a list of entities rather than as
   * the card it configures.
   */
  test("the area's scenes and lights are listed apart, each with its own count", () => {
    const p = lightPanel();
    const found = [
      { id: "scene.bright", name: "Bright Ambience", domain: "scene" },
      { id: "scene.dark", name: "Dark", domain: "scene" },
      { id: "light.decke", name: "Decke", domain: "light" },
      { id: "light.spots", name: "Kino Deckenspots", domain: "light" },
      { id: "light.main", name: "WLED Main", domain: "light" },
    ];
    const html = p._renderAreaGroups(found, new Set(["light.main"]));

    // Two headings, scenes before lamps.
    assert.ok(html.indexOf("Szenen") < html.indexOf("Lichter"));
    // Each counts only its own, and counts what is shown against the total.
    assert.match(html, /<span>Szenen<\/span>\s*<span class="n">2 \/ 2<\/span>/);
    assert.match(html, /<span>Lichter<\/span>\s*<span class="n">2 \/ 3<\/span>/);
    // Every entity still has its row and its switch.
    assert.equal((html.match(/class="arearow"/g) || []).length, 5);
    assert.match(html, /data-key="light\.main"[\s\S]*?/);
    assert.equal((html.match(/aria-checked="false"/g) || []).length, 1);
    // A scene never lands under Lichter.
    const lampHalf = html.slice(html.indexOf("Lichter"));
    assert.doesNotMatch(lampHalf, /scene\./);
  });

  test("a group with nothing in it grows no heading", () => {
    const p = lightPanel();
    const html = p._renderAreaGroups(
      [{ id: "light.spots", name: "Spots", domain: "light" }],
      new Set()
    );
    assert.doesNotMatch(html, /Szenen/);
    assert.match(html, /Lichter/);
  });

  test("leaving the area behind takes its exclusions with it", () => {
    const p = lightPanel();
    p._document.settings.lights = { area: "kino", exclude: ["light.remote"] };
    p._onChange({ target: { dataset: { field: "light-area" }, value: "" } });
    assert.equal(p._document.settings.lights, undefined);
  });

  test("choosing an area keeps the hand-written labels", () => {
    const p = lightPanel();
    p._document.settings.lights = { controls: [{ entity: "scene.dark", name: "Dunkel" }] };
    p._onChange({ target: { dataset: { field: "light-area" }, value: "kino" } });
    assert.deepEqual(p._document.settings.lights, {
      area: "kino",
      controls: [{ entity: "scene.dark", name: "Dunkel" }],
    });
  });
});

describe("the sound profiles editor", () => {
  test("round-trips sound profiles and drops empty fields", () => {
    const doc = { activities: { film: { name: "Film", devices: {} } } };
    panelHelpers.setSoundProfiles(doc, [
      {
        key: "baby",
        name: "Baby Safe",
        icon: "mdi:baby-carriage",
        preset: "Front Baby Safe",
        upmixer: "native",
        volume: "-50",
        max_db: "-38",
        sticky: true,
      },
    ]);
    assert.deepEqual(doc.sound_profiles, {
      baby: {
        name: "Baby Safe",
        icon: "mdi:baby-carriage",
        preset: "Front Baby Safe",
        upmixer: "native",
        volume: -50,
        max_db: -38,
        sticky: true,
      },
    });
    const list = panelHelpers.soundProfiles(doc);
    assert.equal(list.length, 1);
    assert.equal(list[0].sticky, true);
    assert.equal(list[0].max_db, -38);
  });

  test("renaming a sound profile key updates activity references", () => {
    const doc = {
      sound_profiles: { baby: { name: "Baby", volume: -50 } },
      activities: { film: { name: "Film", sound_profile: "baby", devices: {} } },
    };
    panelHelpers.renameSoundProfileKey(doc, "baby", "baby_safe");
    assert.deepEqual(Object.keys(doc.sound_profiles), ["baby_safe"]);
    assert.equal(doc.activities.film.sound_profile, "baby_safe");
  });
});

