"""Regression tests for the Textile adapters, workshop compiler and validator."""

import contextlib
import copy
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts import generate_textile_adapters as adapters
from scripts import generate_textile_workshop as workshop

# Match the verifier's direct-script import path without changing sys.path.
with patch.dict(sys.modules, {"generate_textile_workshop": workshop}):
    from scripts import verify_textile_workshop as verifier


class AdapterTests(unittest.TestCase):
    def setUp(self):
        self.tokens = json.loads(adapters.SOURCE.read_text(encoding="utf-8"))

    def test_motion_converts_duration_but_preserves_composite_easing(self):
        motion = self.tokens["motion"]["threadButton"]
        motion["durationMs"]["$value"] = 1250
        easing = [0.1, 0.3, 0.7, 0.9]
        motion["easing"]["$value"] = easing

        exports = {path.name: value for path, value in adapters.outputs(self.tokens).items()}

        self.assertIn("--til-thread-button-duration: 1250ms;", exports["textile.css"])
        self.assertIn("durationMs: 1250", exports["textile.tokens.ts"])
        preset = json.loads(exports["motion.presets.json"])
        self.assertEqual(preset["threadButton"]["transition"], {"duration": 1.25, "ease": easing})
        figma = json.loads(exports["figma.variables.json"])
        variables = figma["collections"]["Textile Interface"]["variables"]
        self.assertEqual(variables["motion/threadButton/durationMs"], 1250)
        self.assertNotIn("motion/threadButton/easing", variables)
        self.assertEqual(figma["compositeTokens"]["motion/threadButton/easing"], easing)

    def test_check_reports_missing_and_stale_exports_without_repairing_them(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with (
                patch.multiple(adapters, ROOT=root, GENERATED=root / "generated"),
                patch.object(sys, "argv", ["generate_textile_adapters.py", "--check"]),
                contextlib.redirect_stdout(io.StringIO()) as stdout,
            ):
                stale = adapters.GENERATED / "textile.css"
                stale.parent.mkdir()
                stale.write_text("stale")
                self.assertEqual(adapters.main(), 1)
                self.assertIn(str(stale.relative_to(root)), stdout.getvalue())
                missing = adapters.GENERATED / "motion.presets.json"
                self.assertIn(str(missing.relative_to(root)), stdout.getvalue())
                self.assertEqual(stale.read_text(), "stale")
                self.assertFalse(missing.exists())


class WorkshopCompilerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.registry = json.loads(workshop.SOURCE.read_text(encoding="utf-8"))
        cls.core = json.loads(workshop.CORE.read_text(encoding="utf-8"))

    def test_material_options_separate_coverage_modes_and_convert_signed_mm(self):
        surface = copy.deepcopy(self.registry["surfaces"][0])
        surface["pbr"].update(
            alphaCutoff=0.4, displacementScaleMm=2.5, displacementBiasMm=-0.5
        )
        for mode, alpha_test, transparent in (
            ("OPAQUE", 0, False), ("MASK", 0.4, False), ("BLEND", 0, True)
        ):
            with self.subTest(mode=mode):
                surface["pbr"]["alphaMode"] = mode
                recipe = workshop.material_options(surface)
                options = recipe["optionsWithoutTextures"]
                self.assertEqual(recipe["status"], "recipe-not-rendered")
                self.assertEqual(options["alphaTest"], alpha_test)
                self.assertIs(options["transparent"], transparent)
                self.assertAlmostEqual(options["displacementScale"], 0.0025)
                self.assertAlmostEqual(options["displacementBias"], -0.0005)

    def test_legacy_shadow_mode_and_odd_weave_tile_are_rejected(self):
        data = copy.deepcopy(self.registry)
        verifier.validate(data)
        data["global"]["render"]["shadowType"] = "PCFSoftShadowMap"
        with self.assertRaisesRegex(ValueError, "unsupported .* shadow map"):
            verifier.validate(data)
        for identity in ("M02", "M10", "M11", "M16"):
            with self.subTest(material=identity):
                data = copy.deepcopy(self.registry)
                surface = next(row for row in data["surfaces"] if row["id"] == identity)
                surface["textureContract"]["tileSizeMm"][1] = 21 * surface["construction"]["weftSpacingMm"]
                with self.assertRaisesRegex(ValueError, "complete weave periods"):
                    verifier.validate(data)

    def test_contract_receipt_rejects_exact_source_byte_drift(self):
        original = Path.read_bytes
        calls = 0
        with tempfile.TemporaryDirectory() as directory:
            receipt = Path(directory) / "contract.json"
            def simulated_read(path):
                nonlocal calls
                snapshot = original(path)
                if path == verifier.SOURCE:
                    calls += 1
                    if calls > 1:
                        return snapshot + b"\n"
                return snapshot
            write = verifier.write_receipt
            with (patch.object(Path, "read_bytes", simulated_read),
                  patch.object(verifier, "write_receipt", side_effect=lambda _, report: write(receipt, report))):
                with self.assertRaisesRegex(ValueError, "canonical and generated files untouched"):
                    verifier.main()
            self.assertEqual(json.loads(receipt.read_text(encoding="utf-8"))["status"],
                             "failed-or-incomplete")

    def test_ci_comment_or_disabled_step_is_not_runnable(self):
        source = (workshop.ROOT / self.registry["integration"]["ciWorkflow"]).read_text(encoding="utf-8")
        verifier.validate_workflow(source)
        line = "        run: python scripts/verify_textile_visual.py"
        self.assertIn(line, source)
        for altered in ("        # " + line.strip(), "        if: false\n" + line,
                        '        if: ${{ false }}\n' + line):
            with self.subTest(altered=altered):
                with self.assertRaisesRegex(ValueError, "Missing runnable CI steps"):
                    verifier.validate_workflow(source.replace(line, altered, 1))

    def test_failed_contract_run_replaces_previous_success(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            invalid = root / "invalid.json"
            invalid.write_text("{}", encoding="utf-8")
            receipt = root / "artifacts/textile-workshop/contract-evidence.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text('{"status":"complete"}', encoding="utf-8")
            with patch.multiple(verifier, ROOT=root, SOURCE=invalid):
                with self.assertRaises((ValueError, FileNotFoundError)):
                    verifier.main()
            self.assertEqual(json.loads(receipt.read_text(encoding="utf-8"))["status"],
                             "failed-or-incomplete")

    def test_standalone_export_refuses_existing_symlink(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            export = root / "export"
            export.mkdir()
            fixture = root / "protected-fixture.md"
            fixture.write_text("unchanged", encoding="utf-8")
            try:
                (export / "PROMPTS.md").symlink_to(fixture)
            except (OSError, NotImplementedError) as exc:
                self.skipTest(str(exc))
            result = subprocess.run(
                [sys.executable, "-B", "scripts/generate_textile_workshop.py", "--export-directory", str(export)],
                cwd=workshop.ROOT, capture_output=True, check=False)
            self.assertEqual(result.returncode, 2)
            self.assertIn(b"Unsafe standalone export destination", result.stderr)
            self.assertEqual(fixture.read_text(encoding="utf-8"), "unchanged")
            self.assertFalse((export / "traceability.json").exists())

    def test_m02_coverage_map_is_active_in_the_material_recipe(self):
        surface = next(row for row in self.registry["surfaces"] if row["id"] == "M02")
        recipe = workshop.material_options(surface)
        self.assertGreater(surface["construction"]["openAreaRatio"], 0)
        self.assertEqual(recipe["optionsWithoutTextures"]["alphaTest"], 0.5)
        self.assertFalse(recipe["optionsWithoutTextures"]["transparent"])

    def test_status_badge_matches_form_operation_states(self):
        components = {row["id"]: row for row in self.registry["components"]}
        badge = components["C16"]
        self.assertEqual(badge["states"]["operation"], components["C14"]["states"]["operation"])
        self.assertEqual(badge["semantics"]["type"], "status")
        self.assertEqual(badge["semantics"]["keyboard"], [])
        self.assertEqual(badge["states"]["initial"]["operation"], "idle")

    def test_dictionary_units_and_types_do_not_depend_on_first_value(self):
        def dictionary(data):
            generated = workshop.compile_outputs(data, self.core)
            return {row["field"]: row for row in json.loads(
                generated[workshop.BASE / "generated/field-dictionary.json"])}
        before = dictionary(self.registry)
        data = copy.deepcopy(self.registry)
        data["surfaces"].reverse()
        after = dictionary(data)
        self.assertEqual(before["global.coordinates.metersPerMm"]["units"], "meters per millimeter")
        self.assertEqual(before["surfaces[].construction.warpSpacingMm"]["units"], "millimeters")
        key = "surfaces[].construction.yarnDiameterWarpMm"
        self.assertEqual(before[key]["type"], "float | int")
        self.assertEqual(before[key]["type"], after[key]["type"])
        self.assertEqual(before[key]["units"], after[key]["units"])

    def test_standalone_cli_emits_utf8_with_an_ascii_locale(self):
        env = {**os.environ, "LC_ALL": "C", "PYTHONUTF8": "0", "PYTHONCOERCECLOCALE": "0"}
        output = subprocess.check_output(
            [sys.executable, "-B", "scripts/generate_textile_workshop.py", "--prompt", "P-C16"],
            cwd=workshop.ROOT, env=env)
        self.assertEqual(json.loads(output.decode("utf-8"))["promptId"], "P-C16")
        self.assertIn("Checking your preview…".encode("utf-8"), output)

    def test_standalone_exports_light_presets_and_nested_material(self):
        outputs = workshop.compile_outputs(self.registry, self.core, standalone=True)
        for key in ("P-C13", "P-C19", "P-G01"):
            with self.subTest(prompt=key):
                section = next(section for path, body in outputs.items()
                               if path.suffix == ".md" and path.parent.name == "prompts"
                               for section in body.split("\n## ") if section.startswith(key + " "))
                payload = json.loads(section.split("```json\n", 1)[1].split("```", 1)[0])
                self.assertEqual(payload["relevantLightPresets"], self.registry["lightPresets"])
                if key == "P-C19":
                    self.assertIn("M31", [item["id"] for item in payload["resolvedDependencies"]])

    def test_workshop_rejects_invalid_nested_targets_and_channel_mapping(self):
        for mode, expected in (
            ("missing", "unknown dependency MISSING"),
            ("category", "must target surfaces"),
            ("channels", "ORM channels must match"),
        ):
            with self.subTest(mode=mode):
                data = copy.deepcopy(self.registry)
                def record(group, identity):
                    return next(item for item in data[group] if item["id"] == identity)
                if mode == "missing":
                    record("components", "C19")["construction"]["threadMaterialId"] = "MISSING"
                elif mode == "category":
                    record("components", "C08")["materialIds"] = ["C10"]
                else:
                    record("surfaces", "M14")["textureContract"]["requiredMaps"]["orm"]["channels"] = (
                        "R=AO G=metalness multiplier B=roughness multiplier")
                with self.assertRaisesRegex(ValueError, expected):
                    verifier.validate(data)

    def test_standalone_prompt_resolves_cycle_and_shared_source_once(self):
        data = copy.deepcopy(self.registry)
        for group in workshop.GROUPS:
            data[group] = []
        first = {"id": "C01", "name": "First", "componentIds": ["C02", "C03"]}
        second = {"id": "C02", "name": "Second", "componentIds": ["C03", "C01"]}
        third = {"id": "C03", "name": "Third", "sourceIds": ["S00", "S01"]}
        data["components"] = [first, second, third]
        original = copy.deepcopy(data)

        exports = workshop.compile_outputs(data, self.core, standalone=True)
        text = exports[workshop.BASE / "generated/prompts/components.md"]
        payload = json.loads(text.split("```json\n", 1)[1].split("\n```", 1)[0])

        self.assertEqual(payload["promptId"], "P-C01")
        self.assertEqual(payload["resolvedDependencies"], [
            {"id": "C02", "specification": second},
            {"id": "C03", "specification": third},
        ])
        self.assertEqual([source["sourceId"] for source in payload["sources"]], ["S00", "S01"])
        self.assertEqual(data, original)

    def test_prompt_cli_accepts_unprefixed_lowercase_id_and_rejects_unknown_id(self):
        for prompt, expected in (("m14", "P-M14"), ("no-such-prompt", None)):
            with (
                self.subTest(prompt=prompt),
                patch.object(sys, "argv", ["generate_textile_workshop.py", "--prompt", prompt]),
                contextlib.redirect_stdout(io.StringIO()) as stdout,
                contextlib.redirect_stderr(io.StringIO()) as stderr,
            ):
                if expected is None:
                    with self.assertRaises(SystemExit) as exc:
                        workshop.main()
                    self.assertEqual(exc.exception.code, 2)
                    self.assertIn("Unknown prompt ID P-NO-SUCH-PROMPT", stderr.getvalue())
                    self.assertEqual(stdout.getvalue(), "")
                else:
                    self.assertEqual(workshop.main(), 0)
                    payload = json.loads(stdout.getvalue())
                    self.assertEqual(payload["promptId"], expected)
                    self.assertEqual(payload["specification"]["id"], "M14")
                    self.assertTrue(payload["relevantLightPresets"])

    def test_export_cli_rejects_destination_nested_under_canonical_directory(self):
        with (
            patch.object(sys, "argv", [
                "generate_textile_workshop.py", "--export-directory",
                str(workshop.BASE / "generated/prompts"),
            ]),
            contextlib.redirect_stderr(io.StringIO()) as stderr,
            self.assertRaises(SystemExit) as exc,
        ):
            workshop.main()
        self.assertEqual(exc.exception.code, 2)
        self.assertIn("Export outside the canonical workshop directory", stderr.getvalue())


class WorkshopValidatorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.registry = json.loads(workshop.SOURCE.read_text(encoding="utf-8"))

    def test_normalized_fields_accept_endpoints_and_reject_non_numeric_or_nonfinite_values(self):
        for value in (0, 1, True, "0.5", float("nan"), float("inf"), -0.001, 1.001):
            with self.subTest(value=value):
                data = copy.deepcopy(self.registry)
                surface = data["surfaces"][0]
                surface["pbr"]["roughness"] = value
                if type(value) is int:
                    self.assertGreater(verifier.validate(data), 0)
                else:
                    with self.assertRaisesRegex(ValueError, rf'{surface["id"]}\.roughness: outside 0\.\.1'):
                        verifier.validate(data)

    def test_validator_rejects_duplicate_records_in_different_categories(self):
        data = copy.deepcopy(self.registry)
        data["components"][0]["id"] = data["surfaces"][0]["id"]
        with self.assertRaisesRegex(ValueError, "duplicate record IDs"):
            verifier.validate(data)

    def test_validator_rejects_sheen_roughness_in_wrong_texture_channel(self):
        data = copy.deepcopy(self.registry)
        data["surfaces"][0]["textureContract"]["requiredMaps"]["sheenRoughness"]["channels"] = "R=roughness"
        with self.assertRaisesRegex(ValueError, "sheen roughness must occupy alpha"):
            verifier.validate(data)
