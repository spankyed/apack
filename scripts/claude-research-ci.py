"""Replay a pinned Claude integration journey on a disposable GitHub Mac or the explicit local Linux container."""
from contextlib import ExitStack, contextmanager, nullcontext
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import platform
import plistlib
import pwd
import re
import stat
import shutil
import subprocess
import sys
import tarfile
from threading import Event, Thread
from urllib.request import urlopen

CASES = {
    'config-desktop-app': {'CLAUDE_RESEARCH_STATUS_STARTUP': '1', 'CLAUDE_RESEARCH_CONFIG_DESKTOP': '1'},
    'status-desktop-app': {'CLAUDE_RESEARCH_STATUS_STARTUP': '1', 'CLAUDE_RESEARCH_CONFIG_DESKTOP': '1', 'CLAUDE_RESEARCH_STATUS_ROWS': '1'},
    'settings-editors-app': {'CLAUDE_RESEARCH_STATUS_STARTUP': '1', 'CLAUDE_RESEARCH_CONFIG_DESKTOP': '1', 'CLAUDE_RESEARCH_STATUS_ROWS': '1', 'CLAUDE_RESEARCH_SETTINGS_EDITORS': '1'},
    'status-diagnostics-app': {'CLAUDE_RESEARCH_STATUS_STARTUP': '1', 'CLAUDE_RESEARCH_CONFIG_DESKTOP': '1', 'CLAUDE_RESEARCH_STATUS_ROWS': '1', 'CLAUDE_RESEARCH_STATUS_DIAGNOSTICS': '1'},
    'lsp-recommendation-app': {'CLAUDE_RESEARCH_STATUS_STARTUP': '1', 'CLAUDE_RESEARCH_LSP_RECOMMENDATION': 'no'},
    'lsp-recommendation-install-app': {'CLAUDE_RESEARCH_STATUS_STARTUP': '1', 'CLAUDE_RESEARCH_LSP_RECOMMENDATION': 'yes'},
    'lsp-recommendation-never-app': {'CLAUDE_RESEARCH_STATUS_STARTUP': '1', 'CLAUDE_RESEARCH_LSP_RECOMMENDATION': 'never'},
    'lsp-recommendation-disable-app': {'CLAUDE_RESEARCH_STATUS_STARTUP': '1', 'CLAUDE_RESEARCH_LSP_RECOMMENDATION': 'disable'},
    'lsp-recommendation-timeout-app': {'CLAUDE_RESEARCH_STATUS_STARTUP': '1', 'CLAUDE_RESEARCH_LSP_RECOMMENDATION': 'timeout'},
    'shared-images-app': {'CLAUDE_RESEARCH_TERMINAL_CLIENTS': '1', 'CLAUDE_RESEARCH_IMAGE': '1', 'CLAUDE_RESEARCH_IMAGE_PIXELS': '1', 'CLAUDE_RESEARCH_IMAGE_SHM': '1'},
    'file-image-lifetime-app': {'CLAUDE_RESEARCH_TERMINAL_CLIENTS': '1', 'CLAUDE_RESEARCH_IMAGE': '1', 'CLAUDE_RESEARCH_IMAGE_PIXELS': '1', 'CLAUDE_RESEARCH_IMAGE_FILES': '1', 'CLAUDE_RESEARCH_IMAGE_FILE_LIFETIME': '1'},
    'file-images-app': {'CLAUDE_RESEARCH_TERMINAL_CLIENTS': '1', 'CLAUDE_RESEARCH_IMAGE': '1', 'CLAUDE_RESEARCH_IMAGE_PIXELS': '1', 'CLAUDE_RESEARCH_IMAGE_FILES': '1'},
    'client-collapse-app': {},
    'tool-raster-app': {},
    'safe-mode-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_SAFE_MODE': '1', 'CLAUDE_RESEARCH_SELECT_EMPTY': '1'},
    'theme-preview-app': {},
    'idle-redraw-app': {'CLAUDE_RESEARCH_SEARCH_REVIEW': '1', 'CLAUDE_RESEARCH_IDLE_REDRAW': '1'},
    'cwd-navigation-app': {'CLAUDE_RESEARCH_SEARCH_REVIEW': '1', 'CLAUDE_RESEARCH_CWD_NAVIGATION': '1'},
    'search-review-app': {'CLAUDE_RESEARCH_SEARCH_REVIEW': '1'},
    'imported-image-app': {'CLAUDE_RESEARCH_IMPORT_IMAGE': '1'},
    'onboarding-import-app': {},
    'direct-resume-app': {},
    'async-agent-app': {'CLAUDE_RESEARCH_PENDING_DURATION': '1'},
    'window-agent-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_MULTIPLE_WINDOWS': '1', 'CLAUDE_RESEARCH_WINDOW_AGENT': '1'},
    'agent-reconnect-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent-reconnect'},
    'prompt-expiry-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'expiry'},
    'prompt-reconnect-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'reconnect'},
    'agent-media-boundary-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_AGENT_MEDIA_BOUNDARY': '1'},
    'held-helper-main-app': {'CLAUDE_RESEARCH_HELD_HELPER': '1'},
    'held-helper-subagent-app': {'CLAUDE_RESEARCH_HELD_HELPER': '1', 'CLAUDE_RESEARCH_HELD_HELPER_KIND': 'subagent'},
    'system-policy-transition-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_SYSTEM_POLICY': '1', 'CLAUDE_RESEARCH_SYSTEM_POLICY_TRANSITIONS': '1'},
    'question-owner-failure-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'everyday', 'CLAUDE_RESEARCH_QUESTION_OWNER_FAILURE': '1'},
    'lsp-unload-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_LSP': '1', 'CLAUDE_RESEARCH_LSP_UNLOAD': '1'},
    'lsp-lifetime-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_LSP': '1', 'CLAUDE_RESEARCH_LSP_LIFETIME': '1'},
    'lsp-lifecycle-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_LSP': '1', 'CLAUDE_RESEARCH_LSP_LIFECYCLE': '1'},
    'lsp-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_LSP': '1'},
    'native-mcp-legacy-browser-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_MCP_ELICITATION': '1', 'CLAUDE_RESEARCH_NATIVE_MCP_URL': '1', 'CLAUDE_RESEARCH_NATIVE_MCP_BROWSER': '1'},
    'native-mcp-retry-browser-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_MCP_ELICITATION': '1', 'CLAUDE_RESEARCH_NATIVE_MCP_URL': '1', 'CLAUDE_RESEARCH_NATIVE_MCP_URL_RETRY': '1', 'CLAUDE_RESEARCH_NATIVE_MCP_BROWSER': '1', 'CLAUDE_RESEARCH_MCP_RETRY_BROWSER_PAUSE': '1'},
    'native-mcp-browser-return-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_MCP_ELICITATION': '1', 'CLAUDE_RESEARCH_NATIVE_MCP_URL': '1', 'CLAUDE_RESEARCH_MCP_MODERN': '1', 'CLAUDE_RESEARCH_NATIVE_MCP_BROWSER': '1'},
    'native-mcp-modern-url-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_MCP_ELICITATION': '1', 'CLAUDE_RESEARCH_NATIVE_MCP_URL': '1', 'CLAUDE_RESEARCH_MCP_MODERN': '1'},
    'native-mcp-url-retry-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_MCP_ELICITATION': '1', 'CLAUDE_RESEARCH_NATIVE_MCP_URL': '1', 'CLAUDE_RESEARCH_NATIVE_MCP_URL_RETRY': '1'},
    'native-mcp-url-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_MCP_ELICITATION': '1', 'CLAUDE_RESEARCH_NATIVE_MCP_URL': '1'},
    'native-mcp-form-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_MCP_ELICITATION': '1', 'CLAUDE_RESEARCH_NATIVE_MCP_FORM': '1'},
    'mcp-elicitation-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_MCP_ELICITATION': '1'},
    'generic-permissions-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_GENERIC_PERMISSIONS': '1'},
    'tool-permissions-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_TOOL_PERMISSIONS': '1'},
    'text-direction-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'text-wrap', 'CLAUDE_RESEARCH_TEXT_DIRECTION': '1'},
    'text-measurement-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'text-wrap', 'CLAUDE_RESEARCH_TEXT_MEASUREMENT': '1'},
    'resting-hover-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'text-wrap', 'CLAUDE_RESEARCH_RESTING_HOVER': '1'},
    'text-links-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'text-wrap'},
    'notebook-edit-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_NOTEBOOK_EDIT': '1'},
    'mcp-oauth-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_MCP_PANEL': '1', 'CLAUDE_RESEARCH_MCP_OAUTH': '1'},
    'mcp-panel-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_MCP_PANEL': '1'},
    'rich-streaming-model-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_HELD_MODEL_PAUSE': '1', 'CLAUDE_RESEARCH_STREAMING_MODEL_PAUSE': '1', 'CLAUDE_RESEARCH_STREAMING_MODEL_RICH': '1'},
    'streaming-model-pause-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_HELD_MODEL_PAUSE': '1', 'CLAUDE_RESEARCH_STREAMING_MODEL_PAUSE': '1'},
    'held-model-pause-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_HELD_MODEL_PAUSE': '1'},
    'task-manager-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_TASK_MANAGER': '1'},
    'active-tool-pause-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_ACTIVE_TOOL_PAUSE': '1'},
    'active-tool-cancel-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_ACTIVE_TOOL_CANCEL': '1'},
    'pdf-pages-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_READ_MEDIA': '1', 'CLAUDE_RESEARCH_PDF_SUCCESS': '1'},
    'attachment-media-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_READ_MEDIA': '1', 'CLAUDE_RESEARCH_ATTACHMENT_MEDIA': '1'},
    'select-empty-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_SELECT_EMPTY': '1'},
    'compose-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_COMPOSE': '1'},
    'log-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_LOG': '1'},
    'notify-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_NOTIFY': '1'},
    'config-shorthand-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_CONFIG_SHORTHAND': '1'},
    'config-theme-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_CONFIG_THEME': '1'},
    'command-interactions-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_COMMAND_INTERACTIONS': '1'},
    'agent-settings-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_AGENT_SETTINGS': '1'},
    'config-layout-app': {'CLAUDE_RESEARCH_CONFIG_LAYOUT': '1'},
    'config-model-app': {'CLAUDE_RESEARCH_CONFIG_MODEL': '1'},
    'native-action-keys': {},
    'native-action-contexts': {},
    'native-status-host': {},
    'native-sandbox-host': {},
    'darwin-sandbox-app': {},
    'darwin-sandbox-forwarded-app': {},
    'darwin-sandbox-forwarded-denials-app': {},
    'darwin-sandbox-forwarded-remember-app': {},
    'darwin-sandbox-forwarded-retry-app': {},
    'action-keys-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'rich-selection', 'CLAUDE_RESEARCH_ACTION_KEYS_APP': '1'},
    'action-contexts-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'rich-selection', 'CLAUDE_RESEARCH_ACTION_KEYS_APP': '1', 'CLAUDE_RESEARCH_ACTION_KEY_CONTEXTS': '1'},
    'action-dialog-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'rich-selection', 'CLAUDE_RESEARCH_ACTION_KEYS_APP': '1', 'CLAUDE_RESEARCH_ACTION_KEY_DIALOG': '1'},
    'completion-navigation-app': {'CLAUDE_RESEARCH_COMPLETION_NAVIGATION': '1', 'CLAUDE_RESEARCH_ISOLATE_TURN_COST': '1'},
    'agent-structured-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'rich-selection', 'CLAUDE_RESEARCH_AGENT_STRUCTURED': '1'},
    'composer-wrap-app': {'CLAUDE_RESEARCH_STATUS_STARTUP': '1', 'CLAUDE_RESEARCH_COMPOSER_WRAP': '1'},
    'status-startup-app': {'CLAUDE_RESEARCH_STATUS_STARTUP': '1'},
    'agent-caret-fast-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'rich-selection', 'CLAUDE_RESEARCH_AGENT_IME': '1', 'CLAUDE_RESEARCH_AGENT_CARET': '1', 'CLAUDE_RESEARCH_AGENT_CARET_FAST': '1'},
    'agent-caret-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'rich-selection', 'CLAUDE_RESEARCH_AGENT_IME': '1', 'CLAUDE_RESEARCH_AGENT_CARET': '1'},
    'reset-task-app': {'CLAUDE_RESEARCH_PENDING_DURATION': '1', 'CLAUDE_RESEARCH_RESET_TASK': '1'},
    'resume-upload-app': {'CLAUDE_RESEARCH_PENDING_DURATION': '1', 'CLAUDE_RESEARCH_RESET_TASK': '1', 'CLAUDE_RESEARCH_RESET_UPLOAD': '1', 'CLAUDE_RESEARCH_RESUME_UPLOAD': '1'},
    'reset-upload-app': {'CLAUDE_RESEARCH_PENDING_DURATION': '1', 'CLAUDE_RESEARCH_RESET_TASK': '1', 'CLAUDE_RESEARCH_RESET_UPLOAD': '1'},
    'system-policy-unreadable-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_SYSTEM_POLICY': '1', 'CLAUDE_RESEARCH_SYSTEM_POLICY_UNREADABLE': '1'},
    'system-policy-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'agent', 'CLAUDE_RESEARCH_SYSTEM_POLICY': '1'},
    'darwin-system-policy-app': {
        'CLAUDE_RESEARCH_PROMPT_THEME': 'agent',
        'CLAUDE_RESEARCH_SYSTEM_POLICY': '1',
        'CLAUDE_RESEARCH_DARWIN_SYSTEM_POLICY': '1',
        'CLAUDE_RESEARCH_ISOLATE_TURN_COST': '1',
    },
    'darwin-system-policy-unreadable-app': {
        'CLAUDE_RESEARCH_PROMPT_THEME': 'agent',
        'CLAUDE_RESEARCH_SYSTEM_POLICY': '1',
        'CLAUDE_RESEARCH_DARWIN_SYSTEM_POLICY': '1',
        'CLAUDE_RESEARCH_SYSTEM_POLICY_UNREADABLE': '1',
        'CLAUDE_RESEARCH_ISOLATE_TURN_COST': '1',
    },
    'darwin-system-policy-installed-app': {
        'CLAUDE_RESEARCH_PROMPT_THEME': 'agent',
        'CLAUDE_RESEARCH_SYSTEM_POLICY': '1',
        'CLAUDE_RESEARCH_DARWIN_SYSTEM_POLICY': '1',
        'CLAUDE_RESEARCH_ISOLATE_TURN_COST': '1',
    },
    'darwin-system-policy-installed-live-app': {
        'CLAUDE_RESEARCH_PROMPT_THEME': 'agent',
        'CLAUDE_RESEARCH_SYSTEM_POLICY': '1',
        'CLAUDE_RESEARCH_DARWIN_SYSTEM_POLICY': '1',
        'CLAUDE_RESEARCH_DARWIN_POLICY_LIVE': '1',
        'CLAUDE_RESEARCH_ISOLATE_TURN_COST': '1',
    },
    'darwin-system-policy-installed-held-app': {
        'CLAUDE_RESEARCH_PROMPT_THEME': 'agent',
        'CLAUDE_RESEARCH_SYSTEM_POLICY': '1',
        'CLAUDE_RESEARCH_DARWIN_SYSTEM_POLICY': '1',
        'CLAUDE_RESEARCH_DARWIN_POLICY_LIVE': '1',
        'CLAUDE_RESEARCH_ISOLATE_TURN_COST': '1',
    },
    'darwin-system-policy-live-app': {
        'CLAUDE_RESEARCH_PROMPT_THEME': 'agent',
        'CLAUDE_RESEARCH_SYSTEM_POLICY': '1',
        'CLAUDE_RESEARCH_DARWIN_SYSTEM_POLICY': '1',
        'CLAUDE_RESEARCH_DARWIN_POLICY_LIVE': '1',
        'CLAUDE_RESEARCH_ISOLATE_TURN_COST': '1',
    },
    'agent-ime-cancel-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'rich-selection', 'CLAUDE_RESEARCH_AGENT_IME': '1', 'CLAUDE_RESEARCH_AGENT_IME_CANCEL': '1'},
    'agent-ime-lifetime-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'rich-selection', 'CLAUDE_RESEARCH_AGENT_IME': '1', 'CLAUDE_RESEARCH_AGENT_IME_LIFETIME': '1'},
    'tool-width-app': {'CLAUDE_RESEARCH_TOOL_WIDTH': '1'},
    'prompt-timeout-app': {'CLAUDE_RESEARCH_PROMPT_TIMEOUT': '1'},
    'policy-held-client-app': {'CLAUDE_RESEARCH_POLICY_HELD_CLIENT': '1'},
    'action-panes-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'rich-selection', 'CLAUDE_RESEARCH_ACTION_KEYS_APP': '1', 'CLAUDE_RESEARCH_ACTION_KEY_PANES': '1'},
    'agent-source': {'CLAUDE_RESEARCH_PROMPT_THEME': 'rich-selection', 'CLAUDE_RESEARCH_AGENT_SOURCE': '1'},
    'field-bounds': {'CLAUDE_RESEARCH_PROMPT_THEME': 'structured', 'CLAUDE_RESEARCH_FIELD_BOUNDS': '1'},
    'source-fill': {'CLAUDE_RESEARCH_PROMPT_THEME': 'structured', 'CLAUDE_RESEARCH_SOURCE_FILL': '1'},
    'question-tool-notice-app': {'CLAUDE_RESEARCH_PROMPT_THEME': 'everyday', 'CLAUDE_RESEARCH_QUESTION_TOOL_NOTICE': '1'},
    'everyday': {'CLAUDE_RESEARCH_PROMPT_THEME': 'everyday', 'CLAUDE_RESEARCH_ISOLATE_TURN_COST': '1'},
}


def digest(path):
    with path.open('rb') as stream:
        result = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            result.update(chunk)
        return result.hexdigest()


def unpack_tools(bundle, manifest, destination):
    if digest(bundle) != manifest['archiveSha256']:
        raise ValueError('Research archive hash changed')
    with tarfile.open(bundle, 'r:gz') as archive:
        members = archive.getmembers()
        if len(members) != len(manifest['files']) or len(members) > 1000:
            raise ValueError('Research archive member inventory changed')
        seen = set()
        for member in members:
            name = PurePosixPath(member.name)
            if (not member.isfile() or name.is_absolute() or '..' in name.parts
                    or member.name not in manifest['files'] or member.name in seen
                    or member.size > 10 * 1024 * 1024):
                raise ValueError('Unexpected research archive member')
            data = archive.extractfile(member).read()
            if hashlib.sha256(data).hexdigest() != manifest['files'][member.name]:
                raise ValueError('Research source hash changed: ' + member.name)
            target = destination.joinpath(*name.parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            seen.add(member.name)


def validate_host(linux_container=False):
    if linux_container:
        if sys.platform != 'linux' or platform.machine() not in ('aarch64', 'arm64') or not Path('/.dockerenv').is_file():
            raise RuntimeError('Linux Claude acceptance requires the Linux arm64 Docker container')
        return 'linux-arm64'
    if (os.environ.get('GITHUB_ACTIONS') != 'true'
            or os.environ.get('RUNNER_ENVIRONMENT') != 'github-hosted'
            or sys.platform != 'darwin' or platform.machine() != 'arm64'):
        raise RuntimeError('Native Claude acceptance requires a disposable GitHub-hosted macOS arm64 runner')
    return 'darwin-arm64'


def prepare_native_package(target, package, supplied_archive=None):
    if supplied_archive is not None:
        source = Path(supplied_archive).resolve(strict=True)
        if not source.is_file() or digest(source) != target['tarballSha256']:
            raise ValueError('Supplied native package integrity changed')
        shutil.copyfile(source, package)
    else:
        with urlopen(target['url'], timeout=60) as response, package.open('wb') as output:
            shutil.copyfileobj(response, output)
    if digest(package) != target['tarballSha256']:
        raise ValueError('Official native package integrity changed')


def stage_installed_mac(checkout, root):
    if validate_host() != 'darwin-arm64':
        raise RuntimeError('The installer may only be opened on a disposable macOS runner')
    (image,) = sorted((checkout / 'dist').glob('*.dmg'))
    mount = root / 'installer'
    mount.mkdir()
    installed = root / 'Applications' / 'apack.app'
    installed.parent.mkdir()
    subprocess.run(['hdiutil', 'attach', str(image), '-readonly', '-nobrowse', '-mountpoint', str(mount)], check=True, timeout=60)
    try:
        source = mount / installed.name
        subprocess.run(['ditto', str(source), str(installed)], check=True, timeout=90)
        contents = installed / 'Contents'
        with (contents / 'Info.plist').open('rb') as plist:
            info = plistlib.load(plist)
        executable = contents / 'MacOS' / info['CFBundleExecutable']
        files = ['MacOS/' + executable.name, 'Resources/app/build-manifest.json',
                 'Resources/app/packages/default-setup/dist/runtime/index.cjs',
                 'Resources/app/packages/default-setup/dist/runtime/fe.js']
        hashes = {file: digest(contents / file) for file in files}
        if any(digest(source / 'Contents' / file) != expected for file, expected in hashes.items()):
            raise ValueError('Copied app differs from its installer')
    finally:
        subprocess.run(['hdiutil', 'detach', str(mount)], check=True, timeout=60)
    executable = executable.resolve(strict=True)
    if executable.parent != (installed / 'Contents' / 'MacOS').resolve() or not os.access(executable, os.X_OK):
        raise ValueError('Installer did not provide an executable inside its app bundle')
    signature = subprocess.run(['codesign', '--verify', '--deep', '--strict', str(installed)],
                               capture_output=True, text=True, timeout=60)
    (root / 'installed-mac-host.json').write_text(json.dumps({
        'image': image.name, 'imageSha256': digest(image), 'bundleId': info['CFBundleIdentifier'],
        'executable': str(executable), 'files': hashes,
        'signature': {'exitCode': signature.returncode, 'details': signature.stderr.strip()},
    }, indent=2) + '\n')
    return executable


@contextmanager
def replay_directory(case, linux_container=False):
    """Retain one diagnostic run until replacement; never accumulate built app snapshots."""
    if not linux_container:
        root = Path(os.environ['RUNNER_TEMP']) / ('claude-research-' + case)
        root.mkdir(exist_ok=False)
        yield root
        return
    base = Path(os.environ.get('APACK_CLAUDE_RESEARCH_OUTPUT', '/work/.claude-research'))
    base.mkdir(parents=True, exist_ok=True)
    with (base / 'run.lock').open('a+') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise RuntimeError('Another Claude research replay owns this directory') from error
        root = base / 'current'
        marker = root / '.claude-research-replay'
        identity = 'apack-claude-research-replay-v1\n'
        if root.is_symlink():
            raise RuntimeError('Refusing to replace a symlinked research directory')
        if root.exists():
            if not marker.is_file() or marker.is_symlink() or marker.read_text() != identity:
                raise RuntimeError('Refusing to replace an unowned research directory')
            shutil.rmtree(root)
        root.mkdir(mode=0o700)
        marker.write_text(identity)
        yield root


@contextmanager
def darwin_managed_preferences(run_root, control=None, *, unreadable=False, held_helper=False):
    """Stage only absent, root-owned default policy files in a disposable macOS runner."""
    if validate_host() != 'darwin-arm64' or os.geteuid() == 0:
        raise RuntimeError('Policy replay requires an unprivileged hosted desktop session')

    username = pwd.getpwuid(os.geteuid()).pw_name
    if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_-]*', username):
        raise ValueError('Unexpected hosted macOS user name')
    library = Path('/Library')
    managed = library / 'Managed Preferences'
    user_directory = managed / username
    domain = 'com.anthropic.claudecode.plist'
    captions = {
        managed / domain: 'Device policy fallback',
        user_directory / domain: 'Managed OS policy ready',
    }
    if any(os.path.lexists(path) for path in captions):
        raise FileExistsError('Existing Claude managed preferences must be preserved')

    def require_root_directory(directory):
        details = directory.lstat()
        if not stat.S_ISDIR(details.st_mode) or details.st_uid != 0 or details.st_mode & 0o022:
            raise ValueError('Policy directory is not root-controlled: ' + str(directory))

    def privileged(*argv):
        subprocess.run(['/usr/bin/sudo', '-n', *map(str, argv)], check=True, timeout=15)

    require_root_directory(library)
    with ExitStack() as cleanup:
        for directory in (managed, user_directory):
            if not os.path.lexists(directory):
                privileged('/bin/mkdir', '-m', '0755', directory)
                cleanup.callback(privileged, '/bin/rmdir', directory)
            require_root_directory(directory)
        for index, (target, caption) in enumerate(captions.items()):
            stage = run_root / ('managed-policy-' + str(index) + '.plist')
            stage.write_bytes(plistlib.dumps({
                'allowManagedHooksOnly': True,
                'statusLine': {
                    'type': 'command',
                    # Let the two-second policy poll observe withdrawal before periodic refresh.
                    **({'refreshInterval': 8} if held_helper and target.parent == user_directory else {}),
                    'command': "/usr/bin/printf '" + caption + r"\nManaged source has priority\n" + "'",
                },
            }))
            subprocess.run(['/usr/bin/plutil', '-lint', str(stage)], check=True, timeout=15)
            if os.path.lexists(target):
                raise FileExistsError('Existing managed preference must be preserved: ' + str(target))
            privileged('/usr/bin/install', '-o', 'root', '-g', 'wheel', '-m', '0644', stage, target)
            cleanup.callback(privileged, '/bin/rm', target)
            details = target.lstat()
            if not stat.S_ISREG(details.st_mode) or details.st_uid != 0 or stat.S_IMODE(details.st_mode) != 0o644:
                raise ValueError('Unexpected managed preference owner or mode: ' + str(target))
            if digest(target) != digest(stage):
                raise ValueError('Managed preference changed during setup: ' + str(target))
        path = user_directory / domain
        if unreadable:
            privileged('/bin/chmod', '0000', path)
            if stat.S_IMODE(path.lstat().st_mode) != 0:
                raise ValueError('Unreadable fixture did not retain the expected mode')
            try:
                path.read_bytes()
            except PermissionError:
                pass
            else:
                raise ValueError('Hosted desktop user can still read the per-user plist')
        if control is None:
            yield
            return

        control.mkdir(mode=0o700)
        installed = path.lstat()
        finished = Event()
        errors = []

        def handle_policy_requests():
            try:
                for sequence, mode in enumerate((0o000, 0o644), start=1):
                    request = control / ('request-' + str(sequence))
                    while not request.exists():
                        if finished.wait(0.1):
                            return
                    details = path.lstat()
                    if (details.st_dev, details.st_ino, details.st_uid) != (installed.st_dev, installed.st_ino, 0):
                        raise ValueError('Managed preference no longer belongs to this replay')
                    privileged('/bin/chmod', format(mode, '04o'), path)
                    if stat.S_IMODE(path.lstat().st_mode) != mode:
                        raise ValueError('Managed preference mode did not change')
                    temp = control / 'writing-receipt.json'
                    temp.write_text(json.dumps({'sequence': sequence, 'mode': mode, 'path': str(path)}))
                    temp.rename(control / ('receipt-' + str(sequence) + '.json'))
            except Exception as error:
                errors.append(error)

        worker = Thread(target=handle_policy_requests, name='claude-managed-preferences')
        worker.start()
        try:
            yield
        finally:
            finished.set()
            worker.join()
        if errors:
            raise errors[0]


def run(case, linux_container=False):
    if (case.startswith('lsp-recommendation-') or case in ['config-desktop-app', 'status-desktop-app', 'status-diagnostics-app', 'settings-editors-app']) and not linux_container:
        raise ValueError('This native probe requires the reviewed owned Linux route')
    target_platform = validate_host(linux_container)
    if linux_container and case not in ['config-desktop-app', 'status-desktop-app', 'status-diagnostics-app', 'settings-editors-app', 'lsp-recommendation-app', 'lsp-recommendation-install-app', 'lsp-recommendation-never-app', 'lsp-recommendation-disable-app', 'lsp-recommendation-timeout-app', 'shared-images-app', 'file-image-lifetime-app', 'file-images-app', 'client-collapse-app', 'tool-raster-app', 'safe-mode-app', 'theme-preview-app', 'resume-upload-app', 'question-tool-notice-app', 'log-app', 'notify-app', 'compose-app', 'reset-upload-app', 'select-empty-app', 'config-shorthand-app', 'idle-redraw-app', 'cwd-navigation-app', 'search-review-app', 'imported-image-app', 'onboarding-import-app', 'direct-resume-app', 'async-agent-app', 'window-agent-app', 'agent-reconnect-app', 'prompt-expiry-app', 'prompt-reconnect-app', 'agent-media-boundary-app', 'held-helper-main-app', 'held-helper-subagent-app', 'system-policy-transition-app', 'question-owner-failure-app', 'lsp-unload-app', 'lsp-lifetime-app', 'lsp-lifecycle-app', 'lsp-app', 'completion-navigation-app', 'reset-task-app', 'system-policy-unreadable-app', 'system-policy-app', 'agent-ime-cancel-app', 'pdf-pages-app', 'native-mcp-legacy-browser-app', 'native-mcp-retry-browser-app', 'native-mcp-browser-return-app', 'native-mcp-modern-url-app', 'native-mcp-url-retry-app', 'native-mcp-url-app', 'native-mcp-form-app', 'mcp-elicitation-app', 'generic-permissions-app', 'tool-permissions-app', 'text-direction-app', 'text-measurement-app', 'resting-hover-app', 'text-links-app', 'everyday', 'rich-streaming-model-app', 'streaming-model-pause-app', 'notebook-edit-app', 'mcp-oauth-app', 'mcp-panel-app', 'held-model-pause-app', 'task-manager-app', 'active-tool-pause-app', 'active-tool-cancel-app', 'attachment-media-app', 'config-theme-app', 'command-interactions-app', 'agent-settings-app', 'config-layout-app', 'config-model-app', 'agent-structured-app', 'composer-wrap-app', 'status-startup-app', 'action-panes-app', 'policy-held-client-app', 'prompt-timeout-app', 'tool-width-app', 'agent-ime-lifetime-app', 'agent-caret-app', 'agent-caret-fast-app']:
        raise ValueError('Linux container adoption covers reviewed pane, held-policy, prompt-timeout, tool-width Agent IME lifetime and Agent caret profiles only')
    if case not in CASES:
        raise ValueError('Unknown Claude research case')
    checkout = Path(__file__).resolve().parents[1]
    fixture = checkout / 'tests/fixtures/claude-research'
    manifest = json.loads((fixture / 'manifest.json').read_text())
    with replay_directory(case, linux_container) as root:
        print('Claude evidence directory: '+str(root), flush=True)
        research = root / 'research'
        unpack_tools(fixture / 'runner.tgz', manifest, research)
        target = json.loads((fixture / 'linux-arm64.json').read_text()) if linux_container else manifest['target']
        if target['version'] != '2.1.302' or target['platform'] != target_platform:
            raise ValueError('Explicit pinned-target review required')
        package = root / 'native.tgz'
        supplied_archive = os.environ.get('APACK_CLAUDE_RESEARCH_NATIVE_ARCHIVE')
        prepare_native_package(target, package, supplied_archive)
        binary = root / 'claude'
        with tarfile.open(package, 'r:gz') as archive:
            member = archive.getmember('package/claude')
            if not member.isfile():
                raise ValueError('Expected pinned regular native binary')
            with archive.extractfile(member) as source, binary.open('wb') as output:
                shutil.copyfileobj(source, output)
        if digest(binary) != target['binarySha256']:
            raise ValueError('Pinned native binary hash changed')
        binary.chmod(0o700)
        (root / 'provenance.json').write_text(json.dumps({'research': manifest, 'productCommit': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=checkout).decode().strip(), 'case': case, 'executionPlatform': target_platform, 'executedTarget': target, 'suppliedNativeArchive': str(Path(supplied_archive).resolve()) if supplied_archive else None}, indent=2) + '\n')
        if case == 'native-sandbox-host':
            subprocess.run(
                ['node', str(fixture / 'native-sandbox-host.mjs'), str(research), str(binary), str(root)],
                check=True,
                timeout=100,
            )
            return
        sandbox_modes = {'darwin-sandbox-app': [], 'darwin-sandbox-forwarded-app': ['forwarded'],
                         'darwin-sandbox-forwarded-denials-app': ['forwarded-denials'],
                         'darwin-sandbox-forwarded-remember-app': ['forwarded-remember'],
                         'darwin-sandbox-forwarded-retry-app': ['forwarded-mailbox-retry']}
        if case in sandbox_modes:
            mode = sandbox_modes[case]
            subprocess.run(
                ['node', str(fixture / 'native-sandbox-app.mjs'), str(checkout), str(research), str(binary), str(root), *mode],
                check=True,
                timeout=365,
            )
            return
        env = {key: value for key, value in os.environ.items() if not key.startswith('CLAUDE_RESEARCH_')}
        env.update(CASES[case])
        if case == 'tool-raster-app':
            env['TMPDIR'] = str(root)
            command = ['node', str(fixture / 'native-tool-raster-app.mjs'), str(checkout), str(research), str(binary)]
            if linux_container:
                # Claude's print startup refuses bypass admission when launched as root.
                # The desktop and its native children use the image's ordinary user.
                user = pwd.getpwnam('node')
                for path in (root, binary):
                    os.chown(path, user.pw_uid, user.pw_gid)
                configured_broker = env.get('APACK_TERMINAL_BINARY')
                if configured_broker:
                    source = Path(configured_broker).resolve(strict=True)
                    broker = root / 'apack-terminal'
                    shutil.copyfile(source, broker)
                    if digest(broker) != digest(source):
                        raise ValueError('Staged Raster broker integrity changed')
                    os.chown(broker, user.pw_uid, user.pw_gid)
                    broker.chmod(0o500)
                    env['APACK_TERMINAL_BINARY'] = str(broker)
                env['NODE_OPTIONS'] = (env.get('NODE_OPTIONS', '') + ' --import=' + str(fixture / 'linux-electron-launch.mjs')).strip()
                command = ['runuser', '-u', 'node', '--', 'xvfb-run', '-a', '-s', '-screen 0 1280x1024x24', *command]
            subprocess.run(
                command,
                env=env,
                check=True,
                timeout=175,
            )
            return
        if case.startswith('darwin-system-policy-installed-'):
            env['CLAUDE_RESEARCH_INSTALLED_MAC_EXECUTABLE'] = str(stage_installed_mac(checkout, root))
        if case == 'system-policy-transition-app':
            control = Path(os.environ['CLAUDE_RESEARCH_SYSTEM_POLICY_CONTROL'])
            if control.parent != Path('/work/.claude-research') or not control.name.startswith('policy-transition-') or control.resolve() != control or not (control / 'ready.json').is_file():
                raise ValueError('Expected the owned real-policy fixture control directory')
            env['CLAUDE_RESEARCH_SYSTEM_POLICY_CONTROL'] = str(control)
        env['APACK_CHAIN_CORES'] = '2'
        if linux_container:
            env['NODE_OPTIONS'] = (env.get('NODE_OPTIONS', '')+' --import='+str(fixture / 'linux-electron-launch.mjs')).strip()
        script = """import {probeApackControls} from './src/integration/run-apack-controls.mjs';
    const [checkout,binary,root]=process.argv.slice(1);
    const result=await probeApackControls(checkout,binary,root+'/workspaces',root+'/output',__probe_kind__);
    console.log(JSON.stringify(result,null,2));
    if(result.status!=='complete')process.exitCode=1;
    """.replace('__probe_kind__', json.dumps('terminal-managed-transition-app' if case in ['held-helper-main-app', 'held-helper-subagent-app'] else 'terminal-plan-app-theme'))
        if case in ['shared-images-app', 'file-images-app', 'file-image-lifetime-app']:
            script = script.replace('terminal-plan-app-theme', 'terminal-plan-app-composer-layout')
        if case == 'client-collapse-app':
            script = script.replace('terminal-plan-app-theme', 'terminal-plan-app-client')
        if case == 'onboarding-import-app':
            script = script.replace('terminal-plan-app-theme', 'terminal-plan-app-onboarding-import')
        if case in ['direct-resume-app', 'imported-image-app']:
            script = script.replace('terminal-plan-app-theme', 'terminal-plan-app-direct-resume')
        if case in ['resume-upload-app', 'reset-upload-app', 'reset-task-app', 'async-agent-app']:
            script = script.replace('terminal-plan-app-theme', 'terminal-plan-app-task-controls')
        if case in ['policy-held-client-app', 'prompt-timeout-app']:
            script = script.replace('terminal-plan-app-theme', 'terminal-managed-transition-app')
        if case == 'tool-width-app':
            script = script.replace('terminal-plan-app-theme', 'terminal-file-app')
        if case in ['native-action-keys', 'native-action-contexts']:
            script = """import {probeNativeActionKeys} from './src/protocol/native-action-keys.mjs';
    const [checkout,binary,root]=process.argv.slice(1);
    const result=await probeNativeActionKeys(binary,root+'/workspaces',root+'/output',checkout,{scenario:__scenario__});
    console.log(JSON.stringify(result,null,2));
    if(result.status!=='complete')process.exitCode=1;
    """.replace('__scenario__', json.dumps('contexts' if case == 'native-action-contexts' else 'baseline'))
        if case == 'native-status-host':
            script = """import {probePtyStatusOwner} from './src/protocol/pty-status-owner.mjs';
    const [,binary,root]=process.argv.slice(1);
    const result=await probePtyStatusOwner(binary,root+'/workspaces',root+'/output',{privateUserSettings:true});
    console.log(JSON.stringify(result,null,2));
    if(result.status!=='complete')process.exitCode=1;
    """
            output = root / 'output'
            output.mkdir()
            python = subprocess.run(['/usr/bin/python3', '--version'], env=env, capture_output=True, text=True, timeout=15)
            (output / 'native-status-host-tools.json').write_text(json.dumps({
                'python': {'path': '/usr/bin/python3', 'exit': python.returncode, 'stdout': python.stdout, 'stderr': python.stderr},
            }, indent=2) + '\n')
        if case.startswith('darwin-system-policy-'):
            control = root / 'managed-policy-control' if env.get('CLAUDE_RESEARCH_DARWIN_POLICY_LIVE') == '1' else None
            if control is not None:
                env['CLAUDE_RESEARCH_DARWIN_POLICY_CONTROL'] = str(control)
            policy = darwin_managed_preferences(
                root, control, unreadable=case == 'darwin-system-policy-unreadable-app',
                held_helper=case == 'darwin-system-policy-installed-held-app',
            )
        else:
            policy = nullcontext()
        with policy:
            subprocess.run(['node', '--input-type=module', '-e', script, str(checkout), str(binary), str(root)], cwd=research, env=env, check=True, timeout=270 if case == 'lsp-lifecycle-app' else 240 if case in ['file-image-lifetime-app', 'file-images-app', 'theme-preview-app', 'resume-upload-app', 'reset-upload-app', 'prompt-reconnect-app', 'system-policy-transition-app', 'lsp-app', 'completion-navigation-app', 'reset-task-app', 'system-policy-unreadable-app', 'system-policy-app', 'darwin-system-policy-app', 'darwin-system-policy-installed-app', 'darwin-system-policy-unreadable-app', 'darwin-system-policy-live-app', 'darwin-system-policy-installed-live-app', 'darwin-system-policy-installed-held-app', 'agent-ime-cancel-app', 'pdf-pages-app', 'native-mcp-legacy-browser-app', 'native-mcp-retry-browser-app', 'native-mcp-browser-return-app', 'native-mcp-modern-url-app', 'native-mcp-url-retry-app', 'native-mcp-url-app', 'native-mcp-form-app', 'mcp-elicitation-app', 'generic-permissions-app', 'tool-permissions-app', 'action-keys-app', 'action-contexts-app', 'action-dialog-app', 'action-panes-app'] else 210)
            if case == 'darwin-system-policy-installed-held-app':
                for name in ('helper-started.json', 'helper-release.json', 'helper-finished.json', 'retired-child-output.jsonl'):
                    if not (control / name).is_file():
                        raise ValueError('Held policy replay did not retain ' + name)


if __name__ == '__main__':
    linux_container = sys.argv[1:2] == ['--linux-container']
    args = sys.argv[2:] if linux_container else sys.argv[1:]
    if len(args) != 1:
        raise SystemExit('Usage: python3 scripts/claude-research-ci.py <native-action-keys|native-action-contexts|native-status-host|action-keys-app|action-contexts-app|action-dialog-app|action-panes-app|policy-held-client-app|prompt-timeout-app|tool-width-app|agent-ime-lifetime-app|agent-caret-app|agent-caret-fast-app|agent-source|field-bounds|agent-and-fields|source-fill|everyday>')
    for case in (['agent-source', 'field-bounds'] if args[0] == 'agent-and-fields' else [args[0]]):
        run(case, linux_container=linux_container)
