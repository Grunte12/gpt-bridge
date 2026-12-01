import json
import signal
from types import SimpleNamespace
from pathlib import Path

import pytest

from chatgpt_api import dedicated_browser as browser


def _config(tmp_path: Path) -> browser.BrowserConfig:
    chrome = tmp_path / "chrome"
    chrome.write_text("#!/bin/sh\nprintf '%s\\n' 'Chromium 155.0.8059.39'\n")
    chrome.chmod(0o755)
    extension = tmp_path / "extension"
    extension.mkdir()
    (extension / "manifest.json").write_text("{}")
    return browser.BrowserConfig("second", chrome, extension, tmp_path / "state")


def test_background_argv_isolated_profile_only_extension_and_no_cdp(tmp_path):
    config = _config(tmp_path)
    argv = browser.chrome_argv(config, headful=False)
    assert "--window-position=-32000,-32000" in argv
    assert "--window-size=1440,1000" in argv
    assert not any(item.startswith("--headless") for item in argv)
    assert f"--user-data-dir={config.profile}" in argv
    assert f"--disable-extensions-except={config.extension}" in argv
    assert f"--load-extension={config.extension}" in argv
    assert not any("remote-debugging" in item for item in argv)
    assert argv[-1] == "https://chatgpt.com/"


def test_setup_argv_uses_same_profile_without_headless(tmp_path):
    config = _config(tmp_path)
    argv = browser.chrome_argv(config, headful=True)
    assert f"--user-data-dir={config.profile}" in argv
    assert not any(item.startswith("--headless") for item in argv)


def test_branded_chrome_137_or_newer_is_rejected_before_start(tmp_path, monkeypatch):
    config = _config(tmp_path)
    monkeypatch.setattr(browser.subprocess, "run", lambda *_args, **_kwargs:
                       SimpleNamespace(stdout="Google Chrome 155.0.8059.39", stderr="", returncode=0))
    monkeypatch.setattr(browser.subprocess, "Popen", lambda *_args, **_kwargs: pytest.fail("must not spawn"))
    with pytest.raises(RuntimeError, match="ignores --load-extension"):
        browser.start(config)


def test_chrome_for_testing_and_pre_137_branded_chrome_are_supported(tmp_path, monkeypatch):
    config = _config(tmp_path)
    for version in ("Google Chrome for Testing 155.0.8059.39", "Chromium 155.0.8059.39",
                    "Google Chrome 136.0.7103.92"):
        monkeypatch.setattr(browser.subprocess, "run", lambda *_args, _version=version, **_kwargs:
                           SimpleNamespace(stdout=_version, stderr="", returncode=0))
        assert browser.ensure_extension_loading_supported(config.chrome) == version


def test_find_chrome_prefers_cached_cft_over_branded_default(tmp_path, monkeypatch):
    state_dir = tmp_path / "state"
    cft = (state_dir / "chrome-for-testing" / "chrome-mac-arm64" / "Google Chrome for Testing.app" /
           "Contents/MacOS/Google Chrome for Testing")
    cft.parent.mkdir(parents=True)
    cft.touch()
    monkeypatch.setattr(browser.sys, "platform", "darwin")
    monkeypatch.setattr(browser.platform, "machine", lambda: "arm64")
    monkeypatch.delenv("GPT_BRIDGE_CHROME", raising=False)
    monkeypatch.setattr(browser.shutil, "which", lambda _name: None)
    assert browser.find_chrome(state_dir=state_dir) == cft.resolve()


def test_start_returns_existing_owned_process_instead_of_spawning_duplicate(tmp_path, monkeypatch):
    config = _config(tmp_path)
    existing = {"running": True, "supervisor_pid": 10, "chrome_pid": 11, "mode": "background"}
    monkeypatch.setattr(browser, "ensure_extension_loading_supported", lambda _chrome: "Chromium 155.0.8059.39")
    monkeypatch.setattr(browser, "owned_status", lambda _config: existing)
    monkeypatch.setattr(browser.subprocess, "Popen", lambda *args, **kwargs: pytest.fail("must not spawn"))
    assert browser.start(config) is existing


def test_foreign_profile_lock_blocks_start(tmp_path, monkeypatch):
    config = _config(tmp_path)
    config.profile.mkdir(parents=True)
    (config.profile / "SingletonLock").touch()
    monkeypatch.setattr(browser, "owned_status", lambda _config: {"running": False})
    with pytest.raises(RuntimeError, match="unowned process"):
        browser.start(config)


def test_broken_chrome_singleton_symlink_still_blocks_start(tmp_path, monkeypatch):
    config = _config(tmp_path)
    config.profile.mkdir(parents=True)
    (config.profile / "SingletonLock").symlink_to("missing-owner")
    monkeypatch.setattr(browser, "owned_status", lambda _config: {"running": False})
    with pytest.raises(RuntimeError, match="unowned process"):
        browser.start(config)


def test_stop_signals_only_verified_supervisor(tmp_path, monkeypatch):
    config = _config(tmp_path)
    calls = []
    monkeypatch.setattr(browser, "owned_status", lambda _config: {"running": True, "supervisor_pid": 31})
    monkeypatch.setattr(browser.os, "kill", lambda pid, sig: calls.append((pid, sig)))
    assert browser.stop(config) is True
    assert calls == [(31, signal.SIGTERM)]


def test_stop_does_nothing_for_unowned_or_stale_metadata(tmp_path, monkeypatch):
    config = _config(tmp_path)
    monkeypatch.setattr(browser, "owned_status", lambda _config: {"running": False})
    monkeypatch.setattr(browser.os, "kill", lambda *_args: pytest.fail("must not signal"))
    assert browser.stop(config) is False


def test_owned_status_requires_supervisor_and_exact_profile(tmp_path, monkeypatch):
    config = _config(tmp_path)
    config.state_dir.mkdir(parents=True)
    config.pid_file.write_text(json.dumps({"supervisor_pid": 41, "chrome_pid": 42, "mode": "background",
                                           "profile": str(config.profile)}))
    commands = {41: f"python -m {browser.MODULE_MARKER} run --account second",
                42: f"/Applications/Google Chrome --user-data-dir={config.profile}"}
    monkeypatch.setattr(browser, "process_command", commands.get)
    assert browser.owned_status(config)["running"] is True
    commands[42] = "/Applications/Google Chrome --user-data-dir=/personal/profile"
    assert browser.owned_status(config)["running"] is False


def test_setup_is_owned_and_blocks_a_second_mode(tmp_path, monkeypatch):
    config = _config(tmp_path)
    config.state_dir.mkdir(parents=True)
    config.pid_file.write_text(json.dumps({"supervisor_pid": 51, "chrome_pid": 52, "mode": "setup",
                                           "profile": str(config.profile)}))
    commands = {51: f"python -m {browser.MODULE_MARKER} setup --account second",
                52: f"/Applications/Google Chrome --user-data-dir={config.profile}"}
    monkeypatch.setattr(browser, "process_command", commands.get)
    assert browser.owned_status(config)["running"] is True


def test_launch_agent_uses_background_run_and_does_not_keep_restarting(tmp_path, monkeypatch):
    config = _config(tmp_path)
    destination = tmp_path / "agent.plist"
    monkeypatch.setattr(browser.sys, "platform", "darwin")
    browser.install_launch_agent(config, destination)
    text = destination.read_text()
    assert browser.MODULE_MARKER in text and "<string>run</string>" in text
    assert "<key>KeepAlive</key>\n\t<false/>" in text


def _ego_config(tmp_path):
    from dataclasses import replace
    return replace(_config(tmp_path), browser="ego")


def test_ego_background_has_distinct_profile_named_service_and_blank_window(tmp_path):
    from dataclasses import replace
    config = replace(_ego_config(tmp_path), profile_directory="Profile 1")
    argv = browser.chrome_argv(config, headful=False)
    assert config.profile.name == "ego-profile"
    assert f"--user-data-dir={config.profile}" in argv
    assert f"--startup-ego-browser-service={config.ego_service}" in argv
    assert "--window-position=-32000,-32000" in argv
    assert argv[-1] == "about:blank"
    assert "--profile-directory=Profile 1" in argv
    assert browser.CHATGPT_URL not in argv
    assert not any("remote-debugging" in x or "headless" in x for x in argv)
    assert config.ego_service != browser.BrowserConfig("second", config.chrome, config.extension,
                                                       tmp_path / "other", "ego").ego_service


def test_ego_setup_opens_same_profile_visibly(tmp_path):
    config = _ego_config(tmp_path)
    argv = browser.chrome_argv(config, headful=True)
    assert f"--user-data-dir={config.profile}" in argv
    assert "--no-startup-window" not in argv
    assert argv[-1] == browser.CHATGPT_URL


def test_ego_native_cli_targets_only_its_named_service(tmp_path, monkeypatch):
    config = _ego_config(tmp_path)
    calls = []
    monkeypatch.setattr(browser.shutil, "which", lambda _name: "/installed/ego-browser")
    def run(argv, **kwargs):
        calls.append((argv, kwargs))
        return SimpleNamespace(returncode=0, stdout='{"spaceId":7,"page":"p1"}', stderr="")
    monkeypatch.setattr(browser.subprocess, "run", run)
    browser.open_ego_worker(config)
    argv, kwargs = calls[0]
    assert argv[:4] == ["/installed/ego-browser", f"--ego-server-name={config.ego_service}", "nodejs", "-e"]
    assert "taskSpace(entry ? entry.id : name)" in argv[4]
    assert "entry.ownership !== 'agent'" in argv[4]
    assert "newPage" not in argv[4]
    assert "https://chatgpt.com/" not in argv[4]
    assert kwargs["timeout"] == 45


def test_ego_native_cli_error_is_not_retried_or_reported_as_ready(tmp_path, monkeypatch):
    config = _ego_config(tmp_path)
    calls = []
    monkeypatch.setattr(browser.shutil, "which", lambda _name: "/installed/ego-browser")
    def run(*args, **kwargs):
        calls.append(args)
        return SimpleNamespace(returncode=1, stdout="", stderr="not connected")
    monkeypatch.setattr(browser.subprocess, "run", run)
    with pytest.raises(RuntimeError, match="initialization failed"):
        browser.open_ego_worker(config)
    assert len(calls) == 1


def test_ego_requires_installed_cli_before_any_spawn(tmp_path, monkeypatch):
    config = _ego_config(tmp_path)
    monkeypatch.setattr(browser.sys, "platform", "darwin")
    monkeypatch.setattr(browser.shutil, "which", lambda _name: None)
    monkeypatch.setattr(browser.subprocess, "Popen", lambda *args, **kwargs: pytest.fail("must not spawn"))
    with pytest.raises(RuntimeError, match="CLI not found"):
        browser.start(config)


def test_ego_status_requires_browser_profile_and_named_service(tmp_path, monkeypatch):
    config = _ego_config(tmp_path)
    config.state_dir.mkdir()
    metadata = {"supervisor_pid": 41, "chrome_pid": 42, "mode": "background", "browser": "ego",
                "profile": str(config.profile)}
    config.pid_file.write_text(json.dumps(metadata))
    commands = {41: f"python -m {browser.MODULE_MARKER} run --browser ego",
                42: " ".join(browser.chrome_argv(config, headful=False))}
    monkeypatch.setattr(browser, "process_command", commands.get)
    assert browser.owned_status(config)["running"] is True
    commands[42] = commands[42].replace(config.ego_service, config.ego_service + "other")
    assert browser.owned_status(config)["running"] is False
    commands[42] = " ".join(browser.chrome_argv(config, headful=False))
    metadata["browser"] = "chrome"
    config.pid_file.write_text(json.dumps(metadata))
    assert browser.owned_status(config)["running"] is False


def test_profile_prefix_does_not_count_as_owned(tmp_path, monkeypatch):
    config = _config(tmp_path)
    config.state_dir.mkdir()
    config.pid_file.write_text(json.dumps({"supervisor_pid": 41, "chrome_pid": 42, "mode": "background",
                                           "profile": str(config.profile)}))
    commands = {41: f"python -m {browser.MODULE_MARKER} run",
                42: f"chrome --user-data-dir={config.profile}-personal"}
    monkeypatch.setattr(browser, "process_command", commands.get)
    assert browser.owned_status(config)["running"] is False


def test_ego_detached_start_preserves_browser_choice(tmp_path, monkeypatch):
    config = _ego_config(tmp_path)
    monkeypatch.setattr(browser, "ensure_browser_supported", lambda _config: None)
    calls = []
    statuses = iter([{"running": False}, {"running": True}])
    monkeypatch.setattr(browser, "owned_status", lambda _config: next(statuses))
    monkeypatch.setattr(browser.time, "sleep", lambda _seconds: None)
    monkeypatch.setattr(browser.subprocess, "Popen", lambda argv, **kwargs: calls.append(argv))
    assert browser.start(config)["running"] is True
    assert "--ego" in calls[0] and "--chrome" not in calls[0]
    assert calls[0][-2:] == ["--browser", "ego"]


def test_ego_launch_agent_preserves_browser_choice(tmp_path, monkeypatch):
    import plistlib
    config = _ego_config(tmp_path)
    monkeypatch.setattr(browser, "ensure_browser_supported", lambda _config: None)
    monkeypatch.setattr(browser.sys, "platform", "darwin")
    path = browser.install_launch_agent(config, tmp_path / "ego.plist")
    args = plistlib.loads(path.read_bytes())["ProgramArguments"]
    assert "--ego" in args and "--chrome" not in args
    assert args[-2:] == ["--browser", "ego"]


def test_ego_worker_failure_keeps_child_available_until_exit(tmp_path, monkeypatch):
    config = _ego_config(tmp_path)
    monkeypatch.setattr(browser, "ensure_browser_supported", lambda _config: None)
    class Child:
        pid = 31
        terminated = False
        def poll(self): return 0 if self.terminated else None
        def terminate(self): self.terminated = True
        def wait(self, **kwargs):
            assert not self.terminated
            assert config.pid_file.exists()
            self.terminated = True  # Simulate the child exiting on its own.
            return 0
    child = Child()
    monkeypatch.setattr(browser.subprocess, "Popen", lambda *args, **kwargs: child)
    def fail(_config): raise RuntimeError("failed bootstrap")
    monkeypatch.setattr(browser, "open_ego_worker", fail)
    assert browser.supervise(config, headful=False) == 0
    assert child.terminated
    assert not config.pid_file.exists()
    lock = browser._acquire_lock(config)
    lock.close()


def test_ego_default_launch_agent_cannot_replace_chrome_agent(tmp_path, monkeypatch):
    import plistlib
    chrome = _config(tmp_path)
    from dataclasses import replace
    ego = replace(chrome, browser="ego")
    monkeypatch.setattr(browser, "ensure_browser_supported", lambda _config: None)
    monkeypatch.setattr(browser.sys, "platform", "darwin")
    monkeypatch.setattr(browser.Path, "home", lambda: tmp_path)
    chrome_path = browser.install_launch_agent(chrome)
    chrome_bytes = chrome_path.read_bytes()
    ego_path = browser.install_launch_agent(ego)
    assert chrome_path != ego_path
    assert ego_path.name == "org.grunte.gpt-bridge-browser-second-ego.plist"
    assert plistlib.loads(ego_path.read_bytes())["Label"] == "org.grunte.gpt-bridge-browser-second-ego"
    assert chrome_path.read_bytes() == chrome_bytes
    with pytest.raises(RuntimeError, match="different LaunchAgent"):
        browser.install_launch_agent(ego, chrome_path)
    assert chrome_path.read_bytes() == chrome_bytes


@pytest.mark.parametrize("has_adopted_blank_page", [False, True])
def test_ego_native_script_leaves_tabs_to_extension(tmp_path, monkeypatch, has_adopted_blank_page):
    import shutil
    import subprocess
    node = shutil.which("node")
    if not node:
        pytest.skip("node not installed")
    original_run = subprocess.run
    script = []
    monkeypatch.setattr(browser.shutil, "which", lambda _name: "/installed/ego-browser")
    def capture(argv, **kwargs):
        script.append(argv[-1])
        return SimpleNamespace(returncode=0, stdout="", stderr="")
    monkeypatch.setattr(browser.subprocess, "run", capture)
    browser.open_ego_worker(_ego_config(tmp_path))
    prelude = """
    const actions = [];
    const fakeTask = {
      spaceId: 7,
      pages: async () => globalThis.hasAdoptedBlankPage ? [{
        openedBy: 'unknown', label: 'p0', url: async () => 'about:blank',
        goto: async () => { throw Error('navigated adopted user page'); }
      }] : [],
      // A user-owned tab may be present; bootstrap must never enumerate or adopt it.
      tabs: async () => { throw Error('unmanaged tab enumeration'); },
      adopt: async () => { throw Error('unmanaged tab adoption'); },
      newPage: async () => {
        actions.push('newPage');
        return {label: 'p1', url: async () => 'about:blank', goto: async url => actions.push(url)};
      }
    };
    globalThis.listTaskSpaces = async () => [{id: 7, name: 'GPT Bridge isolated worker', ownership: 'agent'}];
    globalThis.taskSpace = async id => { if (id !== 7) throw Error('wrong space'); return fakeTask; };
    """
    postlude = """
    if (actions.length !== 0) throw Error('bootstrap changed tabs');
    """
    result = original_run([node, "--input-type=module", "-e", f"globalThis.hasAdoptedBlankPage = {str(has_adopted_blank_page).lower()};" + prelude + script[0] + postlude],
                          capture_output=True, text=True, timeout=10)
    assert result.returncode == 0, result.stderr


def test_chrome_and_ego_same_account_locks_are_independent(tmp_path):
    from dataclasses import replace
    chrome = _config(tmp_path)
    ego = replace(chrome, browser="ego")
    chrome_lock = browser._acquire_lock(chrome)
    try:
        ego_lock = browser._acquire_lock(ego)
        try:
            for config in (chrome, ego):
                with pytest.raises(RuntimeError, match="already starting or running"):
                    browser._acquire_lock(config)
        finally:
            ego_lock.close()
    finally:
        chrome_lock.close()
    assert chrome.pid_file == chrome.state_dir / "browser.json"
    assert chrome.lock_file == chrome.state_dir / "supervisor.lock"
    assert chrome.log_file == chrome.state_dir / "browser.log"


def test_chrome_and_ego_status_and_stop_use_separate_metadata(tmp_path, monkeypatch):
    from dataclasses import replace
    chrome = _config(tmp_path)
    ego = replace(chrome, browser="ego")
    chrome.state_dir.mkdir()
    commands = {}
    for config, supervisor_pid, child_pid in ((chrome, 41, 42), (ego, 51, 52)):
        config.pid_file.write_text(json.dumps({"supervisor_pid": supervisor_pid, "chrome_pid": child_pid,
                                               "mode": "background", "profile": str(config.profile),
                                               "browser": config.browser}))
        commands[supervisor_pid] = f"python -m {browser.MODULE_MARKER} run --browser {config.browser}"
        commands[child_pid] = " ".join(browser.chrome_argv(config, headful=False))
    monkeypatch.setattr(browser, "process_command", lambda pid: commands.get(pid, ""))
    assert browser.owned_status(chrome)["supervisor_pid"] == 41
    assert browser.owned_status(ego)["supervisor_pid"] == 51
    calls = []
    monkeypatch.setattr(browser.os, "kill", lambda pid, sig: calls.append((pid, sig)))
    assert browser.stop(ego) is True
    assert calls == [(51, signal.SIGTERM)]
    ego.pid_file.unlink()
    assert browser.owned_status(ego)["running"] is False
    assert browser.owned_status(chrome)["running"] is True


def test_ego_supervision_preserves_running_chrome_lock_and_metadata(tmp_path, monkeypatch):
    from dataclasses import replace
    chrome = _config(tmp_path)
    ego = replace(chrome, browser="ego")
    chrome_lock = browser._acquire_lock(chrome)
    original_metadata = '{"chrome": "must survive"}'
    chrome.pid_file.write_text(original_metadata)
    monkeypatch.setattr(browser, "ensure_browser_supported", lambda _config: None)
    monkeypatch.setattr(browser, "open_ego_worker", lambda _config: None)
    monkeypatch.setattr(browser.signal, "signal", lambda *_args: None)
    class Child:
        pid = 51
        def poll(self): return 0
        def wait(self):
            assert json.loads(ego.pid_file.read_text())["browser"] == "ego"
            assert chrome.pid_file.read_text() == original_metadata
            return 0
    monkeypatch.setattr(browser.subprocess, "Popen", lambda *_args, **_kwargs: Child())
    try:
        assert browser.supervise(ego, headful=False) == 0
        assert not ego.pid_file.exists()
        assert chrome.pid_file.read_text() == original_metadata
        with pytest.raises(RuntimeError, match="already starting or running"):
            browser._acquire_lock(chrome)
        lock = browser._acquire_lock(ego)
        lock.close()
    finally:
        chrome_lock.close()


@pytest.mark.parametrize("browser_name", ["chrome", "ego"])
def test_background_and_launch_agent_logs_use_browser_specific_paths(tmp_path, monkeypatch, browser_name):
    from dataclasses import replace
    import plistlib
    config = replace(_config(tmp_path), browser=browser_name)
    monkeypatch.setattr(browser, "ensure_browser_supported", lambda _config: None)
    monkeypatch.setattr(browser.sys, "platform", "darwin")
    monkeypatch.setattr(browser.time, "sleep", lambda _seconds: None)
    statuses = iter([{"running": False}, {"running": True}])
    monkeypatch.setattr(browser, "owned_status", lambda _config: next(statuses))
    logs = []
    def spawn(_argv, **kwargs):
        assert kwargs["stdout"] is kwargs["stderr"]
        logs.append(Path(kwargs["stdout"].name))
    monkeypatch.setattr(browser.subprocess, "Popen", spawn)
    assert browser.start(config)["running"] is True
    expected = config.state_dir / ("ego-browser.log" if browser_name == "ego" else "browser.log")
    assert logs == [expected]
    agent = browser.install_launch_agent(config, tmp_path / "agent.plist")
    payload = plistlib.loads(agent.read_bytes())
    assert payload["StandardOutPath"] == payload["StandardErrorPath"] == str(expected)
