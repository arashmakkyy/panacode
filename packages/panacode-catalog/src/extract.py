import hashlib
import json
import pathlib
import re
import subprocess
import sys
import tempfile
import types
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit


SKILL_FILE = "SKILL.md"
MANIFEST_PATHS = ("plugin.json", ".grok-plugin/plugin.json", ".claude-plugin/plugin.json")
PACKAGE = pathlib.Path(__file__).resolve().parents[1]
LOCK = PACKAGE / "sources.lock.json"
PROMPT_EVIDENCE = PACKAGE / "prompt-evidence.json"
BEHAVIOR_CASES = PACKAGE / "behavior-cases.json"


def git(checkout, *args, input=None):
    return subprocess.run(
        ["git", "-c", "core.longpaths=true", "-C", str(checkout), *args],
        input=input,
        capture_output=True,
        check=True,
    ).stdout


def verified(source, checkout):
    head = git(checkout, "rev-parse", "HEAD").decode().strip()
    if head != source["commit"]:
        raise ValueError(f"{checkout} is at {head}, expected {source['commit']}")
    status = git(checkout, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=all")
    if status:
        raise ValueError(f"{checkout} has local changes: {status.decode().strip()}")


def ensure_checkout(source, checkout, fetch):
    if fetch and not (checkout / ".git").exists():
        remote = urlsplit(source["repository"])
        commit = source["commit"]
        if remote.scheme != "https" or not remote.hostname or remote.username or remote.password:
            raise ValueError(f"Invalid HTTPS source for {checkout.name}")
        if not re.fullmatch(r"[0-9a-f]{40}", commit):
            raise ValueError(f"Invalid Git commit for {checkout.name}")
        checkout.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".panacode-fetch-", dir=checkout.parent) as temp:
            staging = pathlib.Path(temp) / "checkout"
            staging.mkdir()
            git(staging, "init", "--quiet")
            git(
                staging,
                "-c", "core.hooksPath=.git/no-hooks",
                "fetch", "--quiet", "--depth=1", "--no-tags", "--end-of-options",
                source["repository"], commit,
            )
            git(staging, "-c", "core.hooksPath=.git/no-hooks", "checkout", "--quiet", "--detach", commit)
            verified(source, staging)
            # Parent repositories create empty directories for direct submodules.
            if checkout.is_dir() and not any(checkout.iterdir()):
                checkout.rmdir()
            staging.rename(checkout)
    verified(source, checkout)


def in_scope(checkout, relative):
    candidate = (checkout / relative).resolve()
    if not candidate.is_relative_to(checkout.resolve()):
        raise ValueError(f"Source path escapes the checkout: {relative}")
    return candidate


def source_key(source):
    return (source["repository"], source["commit"])


def skill_files(checkout, commit):
    tree = git(checkout, "ls-tree", "-rz", "--full-tree", commit).decode()
    entries = []
    for row in tree.split("\0"):
        if not row:
            continue
        header, file = row.split("\t", 1)
        mode, kind, object_id = header.split()
        if kind == "blob" and mode in ("100644", "100755") and file.split("/")[-1] == SKILL_FILE:
            entries.append((file, object_id))
    if not entries:
        return
    objects = git(checkout, "cat-file", "--batch", input="\n".join(oid for _, oid in entries).encode() + b"\n")
    cursor = 0
    for file, object_id in entries:
        end = objects.index(b"\n", cursor)
        actual, kind, size = objects[cursor:end].decode().split()
        if actual != object_id or kind != "blob":
            raise ValueError(f"Missing pinned Git blob for {file}")
        cursor = end + 1
        content = objects[cursor:cursor + int(size)]
        cursor += int(size) + 1
        yield (file, object_id, content)


def load_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def reference_catalog(checkout, commit):
    # Reuse xAI's published interpretation of its index. Execute the pinned script from the
    # Git object and use it to read manifests. The plugin checkouts only supply data files.
    code = git(checkout, "show", f"{commit}:scripts/plugin_catalog.py")
    module = types.ModuleType("official_marketplace_catalog")
    exec(compile(code, "scripts/plugin_catalog.py", "exec"), module.__dict__)
    return module


def indexed_skill_paths(reference, root):
    manifest = reference.load_manifest(root)
    discovered = {}
    skills = root / "skills"
    if skills.is_dir():
        for folder in sorted(skills.iterdir()):
            if (folder / SKILL_FILE).is_file() and reference.contained(folder / SKILL_FILE, root):
                discovered[folder.resolve()] = folder.name
    for entry in reference.as_list(manifest.get("skills")):
        if isinstance(entry, str):
            folder = reference.resolve_inside(root, entry)
            if folder and (folder / SKILL_FILE).is_file() and reference.contained(folder / SKILL_FILE, root):
                discovered.setdefault(folder, folder.name)
    entries = []
    for directory, name in discovered.items():
        file = directory / SKILL_FILE
        metadata = reference.parse_frontmatter(file)
        item = reference.make_item(metadata.get("name") or name, metadata.get("description", ""))
        entries.append((item, file))
    return sorted(entries, key=lambda entry: entry[0]["name"])[:reference.MAX_ITEMS_PER_CATEGORY]


def runtime_skill_roots(reference, root):
    manifest = next((root / file for file in MANIFEST_PATHS if (root / file).is_file()), None)
    fields = load_json(manifest) if manifest else {}
    choices = reference.as_list(fields.get("skills")) if fields.get("skills") is not None else ["skills"]
    return [in_scope(root, folder) for folder in choices if (root / folder).is_dir()]


def portable_skill(reference, source, checkout, file, object_id, content):
    metadata = reference.parse_frontmatter(in_scope(checkout, file))
    frontmatter = re.match(r"^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)", content.decode("utf-8-sig", errors="replace"))
    folder = pathlib.PurePosixPath(file).parent
    identity = (source["repository"] + "\0" + file).encode()
    return {
        "id": "grok-" + hashlib.sha256(identity).hexdigest()[:24],
        "name": metadata.get("name") or folder.name or SKILL_FILE,
        "description": metadata.get("description", ""),
        "repository": source["repository"],
        "commit": source["commit"],
        "path": file,
        "sha256": hashlib.sha256(content).hexdigest(),
        "blob": object_id,
        "bytes": len(content),
        "resourceRoot": folder.as_posix(),
        "plugins": [],
        "indexedPlugins": [],
        "runtimePlugins": [],
        "disableModelInvocation": metadata.get("disable-model-invocation", "").lower() == "true",
        "userInvocable": metadata.get("user-invocable", "").lower() != "false",
        **({"frontmatter": frontmatter[1]} if frontmatter else {}),
    }


def prompt_evidence(core, roots):
    evidence = load_json(PROMPT_EVIDENCE)
    line_counts = {}
    for checkout, row in [
        *((core, row) for row in evidence["core"] + evidence["callsites"]),
        *((roots[row["plugin"]][0], row) for row in evidence["plugins"]),
    ]:
        file = in_scope(checkout, row["path"])
        if not file.is_file():
            raise ValueError(f"Prompt evidence is missing: {row['path']}")
        if "line" not in row:
            continue
        if file not in line_counts:
            line_counts[file] = len(file.read_text(encoding="utf-8").splitlines())
        if not 1 <= row["line"] <= line_counts[file]:
            raise ValueError(f"Prompt evidence is outside its source file: {row['path']}:{row['line']}")
    return evidence


def behavior_cases(evidence):
    cases = load_json(BEHAVIOR_CASES)
    anchors = [anchor for case in cases for anchor in case["anchors"]]
    expected = [row["name"] for row in evidence["core"]]
    if sorted(anchors) != sorted(expected):
        missing = sorted(set(expected) - set(anchors))
        unknown = sorted(set(anchors) - set(expected))
        raise ValueError(f"Behavior cases do not cover each core prompt anchor once. Missing: {missing}; unknown: {unknown}")
    if len({case["id"] for case in cases}) != len(cases):
        raise ValueError("Behavior case IDs must be unique")
    return cases


def build(source_root, lock, fetch):
    market = source_root / "plugin-marketplace"
    code = source_root / "grok-build"
    ensure_checkout(lock["marketplace"], market, fetch)
    ensure_checkout(lock["grokBuild"], code, fetch)
    reference = reference_catalog(market, lock["marketplace"]["commit"])
    official = load_json(market / ".grok-plugin/plugin-index.json")["plugins"]
    sources = {
        source_key(lock["marketplace"]): (lock["marketplace"], market),
        source_key(lock["grokBuild"]): (lock["grokBuild"], code),
    }
    def load_plugin(plugin):
        checkout = market if plugin["source"] == "vendored" else source_root / "grok-plugin-sources" / plugin["name"]
        if checkout != market:
            ensure_checkout(plugin, checkout, fetch)
        modules = []
        for module in plugin.get("submodules", []):
            local = in_scope(checkout, module["path"])
            ensure_checkout(module, local, fetch)
            modules.append((module, local))
        return plugin, checkout, in_scope(checkout, plugin["pluginRoot"]), modules

    roots = {}
    with ThreadPoolExecutor(max_workers=4) as pool:
        checkouts = list(pool.map(load_plugin, lock["plugins"]))
    for plugin, checkout, root, modules in checkouts:
        roots[plugin["name"]] = (checkout, root)
        sources.setdefault(source_key(plugin), (plugin, checkout))
        for module, local in modules:
            sources.setdefault(source_key(module), (module, local))

    skills = {}
    for key, (source, checkout) in sorted(sources.items()):
        skills[key] = {
            file: portable_skill(reference, source, checkout, file, oid, body)
            for file, oid, body in skill_files(checkout, source["commit"])
        }

    plugins = []
    for plugin in lock["plugins"]:
        name = plugin["name"]
        checkout, root = roots[name]
        actual = reference.extract_plugin(root)
        expected = {key: value for key, value in official[name].items() if key != "sha"}
        if actual != expected or official[name].get("sha", plugin["commit"]) != plugin["commit"]:
            raise ValueError(f"Pinned source diverges from marketplace index: {name}")
        all_skills = skills[source_key(plugin)]
        indexed = indexed_skill_paths(reference, root)
        if [item for item, _ in indexed] != actual["components"].get("skills", []):
            raise ValueError(f"Could not map official skill rows to files: {name}")
        for _, file in indexed:
            all_skills[file.relative_to(checkout.resolve()).as_posix()]["indexedPlugins"].append(name)
        runtime = runtime_skill_roots(reference, root)
        for file, skill in all_skills.items():
            absolute = in_scope(checkout, file)
            if absolute.is_relative_to(root):
                skill["plugins"].append(name)
            if any(absolute.is_relative_to(folder) for folder in runtime):
                skill["runtimePlugins"].append(name)
        plugins.append({
            "name": name,
            "repository": plugin["repository"],
            "commit": plugin["commit"],
            "root": plugin["pluginRoot"],
            **actual,
        })
    if len(plugins) != len(official):
        raise ValueError("Official marketplace entries diverge from the source lock")
    evidence = prompt_evidence(code, roots)
    return {
        "version": 1,
        "sources": [
            {
                "repository": repository,
                "commit": commit,
                "submodules": sources[(repository, commit)][0].get("submodules", []),
            }
            for repository, commit in sorted(sources)
        ],
        "plugins": plugins,
        "skills": [skill for group in skills.values() for skill in group.values()],
        "promptEvidence": evidence,
        "behaviorCases": behavior_cases(evidence),
    }


if __name__ == "__main__":
    try:
        catalog = build(pathlib.Path(sys.argv[1]).resolve(), load_json(LOCK), "--fetch" in sys.argv[2:])
        print(json.dumps(catalog, ensure_ascii=False, separators=(",", ":")))
    except subprocess.CalledProcessError as error:
        raise SystemExit(error.stderr.decode(errors="replace").strip()) from error
