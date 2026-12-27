"""Config validation must fail loudly and name the offending field (A17)."""

from __future__ import annotations

import pytest

from custom_components.kino.core.model import (
    ControlClass,
    LightPosition,
    PowerTarget,
)
from custom_components.kino.core.schema import ConfigErrors, validate


def test_valid_document_round_trips(config_doc):
    config = validate(config_doc)

    assert set(config.activities) == {"aus", "film", "netflix", "musik", "steam"}
    assert config.off_activity == "aus"
    assert config.activities["film"].control_class is ControlClass.FULL
    assert config.activities["film"].devices["barco"].settings == {
        "profile": "HDR 260 HDMI"
    }
    assert config.devices["barco"].unverifiable_settings == frozenset({"profile"})
    assert config.devices["shield"].required is False
    assert config.volume_device == "trinnov"


def test_inline_settings_and_nested_settings_are_equivalent(config_doc):
    config_doc["activities"]["film"]["devices"]["trinnov"] = {
        "power": True,
        "settings": {"source": "zidoo", "volume": -30.0},
    }
    config = validate(config_doc)
    assert config.activities["film"].devices["trinnov"].settings == {
        "source": "zidoo",
        "volume": -30.0,
    }


def test_power_off_requirement_is_understood(config_doc):
    config_doc["activities"]["musik"]["devices"]["barco"] = {"power": False}
    config = validate(config_doc)
    requirement = config.activities["musik"].devices["barco"]
    assert requirement.power is PowerTarget.OFF
    assert config.activities["musik"].requires("barco") is False


def test_unknown_device_in_activity_names_activity_device_and_path(config_doc):
    config_doc["activities"]["film"]["devices"]["beamer"] = {"power": True}

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    paths = [error.path for error in excinfo.value.errors]
    assert "activities.film.devices.beamer" in paths
    assert "unbekanntes Gerät" in str(excinfo.value)


def test_unknown_driver_is_rejected(config_doc):
    config_doc["devices"]["barco"]["driver"] = "beamer9000"

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    assert any(e.path == "devices.barco.driver" for e in excinfo.value.errors)


def test_typo_in_field_name_is_not_silently_accepted(config_doc):
    config_doc["devices"]["trinnov"]["startup_timout"] = 30

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    assert any(e.path == "devices.trinnov.startup_timout" for e in excinfo.value.errors)


def test_off_activity_may_not_power_anything_on(config_doc):
    config_doc["activities"]["aus"]["devices"] = {"barco": {"power": True}}

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    assert any("Aus-Aktivität" in e.message for e in excinfo.value.errors)


def test_device_used_by_no_activity_is_a_warning_not_an_error(config_doc):
    # A device added but not yet wired into an activity is the normal state
    # right after "+ Gerät"; it must not block saving (FR-115). It is still
    # surfaced, as a non-blocking warning.
    config_doc["devices"]["appletv"] = {
        "driver": "generic",
        "name": "Apple TV",
        "entities": {"media_player": "media_player.appletv"},
    }

    config = validate(config_doc)

    assert any(
        path == "devices.appletv" and "keiner Aktivität" in message
        for path, message in config.warnings
    )


def test_a_used_device_raises_no_warning(config_doc):
    config = validate(config_doc)
    assert all("keiner Aktivität" not in message for _, message in config.warnings)


def test_dependency_cycles_are_rejected(config_doc):
    config_doc["devices"]["barco"]["depends_on"] = ["madvr"]
    config_doc["devices"]["madvr"]["depends_on"] = ["barco"]

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    assert any("zyklische Abhängigkeit" in e.message for e in excinfo.value.errors)


def test_invalid_entity_id_is_rejected(config_doc):
    config_doc["devices"]["madvr"]["entities"]["power"] = "madvr_envy"

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    assert any(e.path == "devices.madvr.entities.power" for e in excinfo.value.errors)


def test_light_scene_must_be_a_scene_entity(config_doc):
    config_doc["activities"]["film"]["light_scene"] = "script.dark"

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    assert any(e.path == "activities.film.light_scene" for e in excinfo.value.errors)


def test_volume_bounds_must_be_ordered(config_doc):
    config_doc["settings"]["volume"]["min_db"] = -10
    config_doc["settings"]["volume"]["max_db"] = -40

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    assert any(e.path == "settings.volume" for e in excinfo.value.errors)


def test_all_errors_are_reported_in_one_pass(config_doc):
    config_doc["devices"]["barco"]["driver"] = "nope"
    config_doc["activities"]["film"]["light_scene"] = "light.dark"
    config_doc["settings"]["off_activity"] = "offline"

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    assert len(excinfo.value.errors) >= 3


def test_no_lights_configured_means_no_light_row(config_doc):
    config = validate(config_doc)

    assert config.lights.controls == ()
    assert config.lights.position is LightPosition.BELOW


def test_lights_accept_the_short_hand_list(config_doc):
    config_doc["settings"]["lights"] = ["scene.dark", "light.kino_deckenspots"]

    config = validate(config_doc)

    assert [c.entity for c in config.lights.controls] == [
        "scene.dark",
        "light.kino_deckenspots",
    ]
    assert config.lights.controls[0].momentary is True
    assert config.lights.controls[1].momentary is False
    assert config.lights.title == "Licht"


def test_lights_keep_their_configured_order_and_labels(config_doc):
    config_doc["settings"]["lights"] = {
        "title": "Beleuchtung",
        "position": "above",
        "controls": [
            {"entity": "scene.low_ambience", "name": "Gedimmt", "icon": "mdi:lamp"},
            "switch.kino_led",
        ],
    }

    config = validate(config_doc)

    assert config.lights.position is LightPosition.ABOVE
    assert config.lights.title == "Beleuchtung"
    first, second = config.lights.controls
    assert (first.entity, first.name, first.icon) == (
        "scene.low_ambience",
        "Gedimmt",
        "mdi:lamp",
    )
    assert (second.entity, second.name) == ("switch.kino_led", None)


def test_a_light_entity_nothing_can_switch_is_rejected(config_doc):
    config_doc["settings"]["lights"] = ["sensor.kino_temperatur"]

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    assert any(
        e.path == "settings.lights.controls[0].entity" for e in excinfo.value.errors
    )


def test_a_light_listed_twice_is_a_typo_not_two_buttons(config_doc):
    config_doc["settings"]["lights"] = ["scene.dark", "scene.dark"]

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    assert any(e.path == "settings.lights.controls[1]" for e in excinfo.value.errors)


def test_an_empty_light_title_is_written_as_a_string(config_doc):
    """The row without a heading — the spelling the README documents.

    A bare ``title:`` is YAML null, which this schema rejects the way it
    rejects null in eleven other fields. So the way to ask for no heading is
    an explicit empty string, and that has to keep working.
    """
    config_doc["settings"]["lights"] = {"title": "  ", "controls": ["scene.dark"]}

    assert validate(config_doc).lights.title == ""


def test_a_null_light_title_is_rejected_by_name(config_doc):
    config_doc["settings"]["lights"] = {"title": None, "controls": ["scene.dark"]}

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    assert any(e.path == "settings.lights.title" for e in excinfo.value.errors)


def test_an_unknown_light_position_names_the_field(config_doc):
    config_doc["settings"]["lights"] = {"position": "links", "controls": []}

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    assert any(e.path == "settings.lights.position" for e in excinfo.value.errors)


def test_a_misspelled_light_field_is_named(config_doc):
    config_doc["settings"]["lights"] = {
        "controls": [{"entity": "scene.dark", "lable": "x"}]
    }

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    assert any(
        e.path == "settings.lights.controls[0].lable" for e in excinfo.value.errors
    )


def test_an_area_is_all_the_configuration_a_light_card_needs(config_doc):
    """The point of FR-36d: name the room, not every lamp in it."""
    config_doc["settings"]["lights"] = {"area": "kino"}

    config = validate(config_doc)

    assert config.lights.area == "kino"
    assert config.lights.controls == ()
    assert config.lights.exclude == frozenset()


def test_an_area_and_hand_written_controls_coexist(config_doc):
    config_doc["settings"]["lights"] = {
        "area": "kino",
        "exclude": ["light.theater_remote_button_backlight"],
        "controls": [{"entity": "scene.dark", "name": "Dunkel"}],
    }

    config = validate(config_doc)

    assert config.lights.area == "kino"
    assert config.lights.exclude == frozenset({"light.theater_remote_button_backlight"})
    assert config.lights.controls[0].name == "Dunkel"


def test_an_empty_area_is_rejected_rather_than_silently_ignored(config_doc):
    config_doc["settings"]["lights"] = {"area": "   "}

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    assert any(e.path == "settings.lights.area" for e in excinfo.value.errors)


def test_an_area_that_is_not_text_names_the_field(config_doc):
    config_doc["settings"]["lights"] = {"area": 7}

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    assert any(e.path == "settings.lights.area" for e in excinfo.value.errors)


def test_an_exclusion_that_is_not_an_entity_is_named(config_doc):
    config_doc["settings"]["lights"] = {"area": "kino", "exclude": ["kino_spots"]}

    with pytest.raises(ConfigErrors) as excinfo:
        validate(config_doc)

    assert any(e.path == "settings.lights.exclude[0]" for e in excinfo.value.errors)


def test_an_area_fills_the_card_and_the_configured_order_still_wins(config_doc):
    """FR-36d: name the room; the hand-written entries stay in front."""
    config_doc["settings"]["lights"] = {
        "area": "kino",
        "controls": [{"entity": "scene.dark", "name": "Dunkel"}],
    }
    panel = validate(config_doc).lights

    resolved = panel.resolve(
        [
            ("light.spots", "Kino Deckenspots"),
            ("scene.dark", "Dark"),
            ("scene.bright", "Bright Ambience"),
        ]
    )

    # The configured one first, keeping its label and not appearing twice.
    assert [c.entity for c in resolved] == [
        "scene.dark",
        "scene.bright",
        "light.spots",
    ]
    assert resolved[0].name == "Dunkel"
    assert resolved[1].name is None


def test_an_excluded_entity_is_dropped_whichever_side_it_came_from(config_doc):
    config_doc["settings"]["lights"] = {
        "area": "kino",
        "exclude": ["light.remote_backlight", "scene.dark"],
        "controls": [{"entity": "scene.dark", "name": "Dunkel"}],
    }
    panel = validate(config_doc).lights

    resolved = panel.resolve(
        [("light.remote_backlight", "Remote"), ("light.spots", "Spots")]
    )

    assert [c.entity for c in resolved] == ["light.spots"]


def test_without_an_area_nothing_is_discovered(config_doc):
    config_doc["settings"]["lights"] = {"controls": ["scene.dark"]}
    panel = validate(config_doc).lights

    assert [c.entity for c in panel.resolve()] == ["scene.dark"]


def test_discovery_is_ordered_by_name_not_by_entity_id(config_doc):
    config_doc["settings"]["lights"] = {"area": "kino"}
    panel = validate(config_doc).lights

    resolved = panel.resolve(
        [
            ("light.zzz", "Ambilight"),
            ("light.aaa", "Vorhang"),
            ("scene.mmm", "Dunkel"),
        ]
    )

    assert [c.entity for c in resolved] == ["light.zzz", "scene.mmm", "light.aaa"]


def test_shipped_default_document_is_valid():
    """
    The starter config we write on first setup must load cleanly.

    YAML 1.1 turns bare `off` into False, which would silently mangle
    `control_class: off` — this test is what catches that.
    """
    import yaml

    from custom_components.kino.config_store import DEFAULT_DOCUMENT

    config = validate(yaml.safe_load(DEFAULT_DOCUMENT))

    assert config.off_activity == "aus"
    assert config.activities["aus"].control_class is ControlClass.OFF
    assert config.activities["film"].devices["barco"].settings == {
        "profile": "HDR 260 HDMI"
    }
    assert config.activities["musik"].requires("barco") is False
    assert config.devices["shield"].required is False
    # The light card ships pointed at an area — it is what makes the card
    # usable with the theater off, without listing a single lamp.
    assert config.lights.area == "kino"
    assert "light.wled_front_main" in config.lights.exclude
    # What is listed by hand is only the German labelling of the scenes.
    assert [c.entity for c in config.lights.controls] == [
        "scene.dark",
        "scene.low_ambience",
        "scene.bright_ambience",
    ]
    assert config.lights.controls[0].name == "Dunkel"


class TestSoundProfilesSchema:
    def test_valid_sound_profiles_and_activity_default(self, config_doc):
        config_doc["sound_profiles"] = {
            "kino_front": {
                "name": "Kino Front",
                "icon": "mdi:sofa-single",
                "preset": "Front Bass Boost",
                "upmixer": "auto",
                "volume": -30,
            },
            "baby": {
                "name": "Baby Safe",
                "icon": "mdi:baby-carriage",
                "preset": "Front Baby Safe",
                "upmixer": "native",
                "volume": -50,
                "max_db": -38,
                "sticky": True,
            },
        }
        config_doc["activities"]["film"]["sound_profile"] = "kino_front"

        config = validate(config_doc)

        assert list(config.sound_profiles) == ["kino_front", "baby"]
        assert config.sound_profiles["baby"].sticky is True
        assert config.effective_max_db("baby") == -38.0
        assert config.effective_max_db("kino_front") == config.volume_max_db
        assert config.activities["film"].sound_profile == "kino_front"

    def test_rejects_empty_profile(self, config_doc):
        config_doc["sound_profiles"] = {"empty": {"name": "Leer"}}
        with pytest.raises(ConfigErrors) as exc:
            validate(config_doc)
        assert any(e.path == "sound_profiles.empty" for e in exc.value.errors)

    def test_rejects_volume_above_profile_max_db(self, config_doc):
        config_doc["sound_profiles"] = {
            "baby": {"name": "Baby", "volume": -30, "max_db": -38}
        }
        with pytest.raises(ConfigErrors) as exc:
            validate(config_doc)
        assert any(e.path == "sound_profiles.baby.volume" for e in exc.value.errors)

    def test_rejects_unknown_activity_sound_profile(self, config_doc):
        config_doc["activities"]["film"]["sound_profile"] = "does_not_exist"
        with pytest.raises(ConfigErrors) as exc:
            validate(config_doc)
        assert any(e.path == "activities.film.sound_profile" for e in exc.value.errors)

    def test_apply_sound_profile_overrides_volume_and_preset(self, config_doc):
        config_doc["sound_profiles"] = {
            "baby": {
                "name": "Baby Safe",
                "preset": "Front Baby Safe",
                "upmixer": "native",
                "volume": -50,
                "max_db": -38,
                "sticky": True,
            }
        }
        config = validate(config_doc)
        effective = config.apply_sound_profile(config.activities["film"], "baby")
        assert effective.devices["trinnov"].settings == {
            "source": "zidoo",
            "preset": "Front Baby Safe",
            "upmixer": "native",
            "volume": -50.0,
        }
