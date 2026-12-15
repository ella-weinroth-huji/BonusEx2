import json
import re
import struct
from pathlib import Path

EXT_DIR = Path(__file__).resolve().parent / "part_c_chrome_extension"


def test_no_underscore_files_in_extension_dir():
    """Chrome rejects any file/folder starting with '_' (other than _locales)."""
    offending = [
        p.relative_to(EXT_DIR)
        for p in EXT_DIR.rglob("*")
        if p.name.startswith("_") and p.name != "_locales"
    ]
    assert not offending, f"Chrome forbids underscore-prefixed items: {offending}"


def test_manifest_v3_and_referenced_files_exist():
    manifest_path = EXT_DIR / "manifest.json"
    assert manifest_path.is_file()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    assert manifest["manifest_version"] == 3
    assert "storage" in manifest["permissions"]

    popup_file = EXT_DIR / manifest["action"]["default_popup"]
    assert popup_file.is_file()

    for size_str, rel_icon in manifest["icons"].items():
        icon_path = EXT_DIR / rel_icon
        assert icon_path.is_file(), f"Missing icon {rel_icon}"
        data = icon_path.read_bytes()
        assert data.startswith(b"\x89PNG\r\n\x1a\n")
        width, height = struct.unpack(">II", data[16:24])
        assert width == height == int(size_str)

    for cs in manifest["content_scripts"]:
        for js_rel in cs["js"]:
            assert (EXT_DIR / js_rel).is_file(), f"Missing JS {js_rel}"
        for css_rel in cs["css"]:
            assert (EXT_DIR / css_rel).is_file(), f"Missing CSS {css_rel}"


def test_dictionary_richness_all_cefr_levels_and_homograph_guards():
    dict_src = (EXT_DIR / "dictionary.js").read_text(encoding="utf-8")
    # Match compact RAW rows: ["id", "en", [...], "LEVEL", ...
    rows = re.findall(r'\[\s*"([^"]+)"\s*,\s*"([^"]+)"\s*,\s*\[[^\]]+\]\s*,\s*"(A1|A2|B1|B2|C1|C2)"', dict_src)
    ids_found = [r[0].strip() for r in rows]
    levels_found = [r[2] for r in rows]

    assert len(ids_found) >= 220, f"Expected >= 220 dictionary entries, got {len(ids_found)}"
    assert len(ids_found) == len(set(ids_found)), (
        f"Duplicate word IDs: {[x for x in ids_found if ids_found.count(x) > 1]}"
    )

    for lvl in ("A1", "A2", "B1", "B2", "C1", "C2"):
        count = levels_found.count(lvl)
        assert count >= 30, f"Expected at least 30 words for CEFR {lvl}, got {count}"

    for homograph in ('"מספר"', '"לספר"', '"החדשות"', '"חברות"'):
        assert homograph in dict_src


def test_popup_dom_ids_match_between_html_and_js():
    html_src = (EXT_DIR / "popup.html").read_text(encoding="utf-8")
    js_src = (EXT_DIR / "popup.js").read_text(encoding="utf-8")

    queried_ids = set(re.findall(r'getElementById\("([^"]+)"\)', js_src))
    html_ids = set(re.findall(r'id="([^"]+)"', html_src))

    missing = queried_ids - html_ids
    assert not missing, f"popup.js references missing HTML IDs: {missing}"


def test_engine_and_content_performance_and_safety_invariants():
    engine_src = (EXT_DIR / "engine.js").read_text(encoding="utf-8")
    content_src = (EXT_DIR / "content.js").read_text(encoding="utf-8")

    for sym in (
        "MAX_PER_PAGE_NORMAL",
        "BLOCKED_SURFACE_FORMS",
        "computeContextClarity",
        "computeCefrFit",
        "computeEffectiveGap",
        "planTextReplacements",
    ):
        assert sym in engine_src

    assert 'createElement("bdi")' in content_src
    assert '"INPUT"' in content_src and '"TEXTAREA"' in content_src
    assert "WeakSet" in content_src
    assert "requestIdleCallback" in content_src
    assert "pendingMutationRoots" in content_src


def test_v2_gemini_nano_review_and_name_tagging_wiring():
    manifest = json.loads((EXT_DIR / "manifest.json").read_text(encoding="utf-8"))
    sw = manifest["background"]["service_worker"]
    assert (EXT_DIR / sw).is_file()

    js_order = manifest["content_scripts"][0]["js"]
    assert "names.js" in js_order
    assert js_order.index("names.js") < js_order.index("engine.js")

    names_src = (EXT_DIR / "names.js").read_text(encoding="utf-8")
    for sym in ("FIRST_NAMES", "SURNAMES", "PERSON_TITLES", '"מאיר"', '"כהן"'):
        assert sym in names_src

    engine_src = (EXT_DIR / "engine.js").read_text(encoding="utf-8")
    assert "detectNameSuspects" in engine_src
    assert "blockNameSuspects" in engine_src
    assert "nameHints" in engine_src
    assert "evaluateAutoProgression" in engine_src
    assert "getDiglotStage" in engine_src

    bg_src = (EXT_DIR / "background.js").read_text(encoding="utf-8")
    assert "LanguageModel" in bg_src
    assert "responseConstraint" in bg_src
    assert "generativelanguage.googleapis.com" in bg_src
    assert '"lw-review"' in bg_src and '"lw-review-batch"' in bg_src
    assert "resolveGeminiModels" in bg_src
    assert "thinkingBudget" not in bg_src

    assert "https://generativelanguage.googleapis.com/*" in manifest.get("host_permissions", [])

    content_src = (EXT_DIR / "content.js").read_text(encoding="utf-8")
    assert '"lw-review"' in content_src
    assert "IntersectionObserver" in content_src
    assert '"lw-pending", "lw-show-he"' in content_src

    for page in ("popup.html", "demo_page.html"):
        src = (EXT_DIR / page).read_text(encoding="utf-8")
        assert src.index('src="names.js"') < src.index('src="engine.js"')
