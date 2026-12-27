/**
 * DEIZA CODE — What the agent knows about where it is: folder, git, project type and the
 * project's own rules. The home folder (or a whole disk) is not a project: it is not scanned.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const GIT_OPTS = { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 4000 };
const IGNORED_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', '.cache', '__pycache__', '.venv', 'venv', 'target', 'vendor', '.gradle', '.idea']);
// Personal folders that are never worth walking when the search starts at home.
const HOME_SKIP = new Set(['Library', 'AppData', 'Applications', 'Music', 'Movies', 'Pictures', 'Photos', 'snap', 'OneDriveTemp']);
const RULE_FILES = ['DEIZA.md', 'AGENTS.md', '.deizarules'];
const RULES_MAX = 24000;

/** Home, its parent or a disk root: "this computer", not a project. */
function isBroadFolder(dir = process.cwd()) {
  const full = path.resolve(dir);
  const home = path.resolve(os.homedir());
  return full === home || full === path.dirname(home) || full === path.parse(full).root;
}

function gitOut(args) {
  return execFileSync('git', args, GIT_OPTS).trim();
}

function getGitContext() {
  if (isBroadFolder()) return { isGit: false };
  try {
    const branch = gitOut(['rev-parse', '--abbrev-ref', 'HEAD']);
    const status = gitOut(['status', '--short']);
    let log = '';
    try { log = gitOut(['log', '--oneline', '-5']); } catch { /* no commits yet */ }
    const lines = status ? status.split('\n') : [];
    return { isGit: true, branch, status: lines.length ? lines.slice(0, 60).join('\n') + (lines.length > 60 ? `\n… (${lines.length - 60} more)` : '') : 'Clean working tree', log };
  } catch {
    return { isGit: false };
  }
}

function getProjectFiles(dir = process.cwd(), depth = 2, max = 80) {
  if (isBroadFolder(dir)) return [];
  const files = [];
  const scan = (current, level) => {
    if (level > depth || files.length >= max) return;
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (files.length >= max) return;
      if (IGNORED_DIRS.has(e.name) || e.name.startsWith('.')) continue;
      const full = path.join(current, e.name);
      if (e.isDirectory()) {
        if (level === depth) files.push(`${path.relative(dir, full)}/`);
        else scan(full, level + 1);
      } else files.push(path.relative(dir, full));
    }
  };
  scan(dir, 1);
  return files;
}

/** Rules, most general first: ~/.deiza/AGENTS.md, then from the repository root down to the folder. */
function getProjectRules(dir = process.cwd()) {
  const found = [];
  const add = (file, label) => {
    try {
      const content = fs.readFileSync(file, 'utf-8').trim();
      if (content) found.push({ file: label, content: content.slice(0, RULES_MAX) });
    } catch { /* not there */ }
  };
  for (const name of RULE_FILES) add(path.join(os.homedir(), '.deiza', name), `~/.deiza/${name}`);
  if (isBroadFolder(dir)) return found;
  const chain = [];
  let current = path.resolve(dir);
  for (let i = 0; i < 12; i++) {
    chain.unshift(current);
    if (fs.existsSync(path.join(current, '.git'))) break;
    const up = path.dirname(current);
    if (up === current || isBroadFolder(up)) break;
    current = up;
  }
  // without a repository, only the folder itself counts
  const dirs = fs.existsSync(path.join(chain[0], '.git')) ? chain : [path.resolve(dir)];
  for (const d of dirs) {
    for (const name of RULE_FILES) {
      const file = path.join(d, name);
      if (fs.existsSync(file)) { add(file, path.relative(dir, file) || name); break; }
    }
  }
  return found;
}

const PROJECT_MARKERS = [
  ['package.json', 'Node.js'], ['Cargo.toml', 'Rust'], ['pyproject.toml', 'Python'], ['requirements.txt', 'Python'],
  ['go.mod', 'Go'], ['pom.xml', 'Java'], ['build.gradle', 'Java / Kotlin'], ['build.gradle.kts', 'Java / Kotlin'], ['composer.json', 'PHP'],
  ['Gemfile', 'Ruby'], ['pubspec.yaml', 'Dart / Flutter'], ['CMakeLists.txt', 'C / C++'], ['index.html', 'Web'],
];
function detectProjectType(dir = process.cwd()) {
  if (isBroadFolder(dir)) return '';
  const hit = PROJECT_MARKERS.find(([file]) => fs.existsSync(path.join(dir, file)));
  return hit ? hit[1] : '';
}

/** The scripts the project already has: how to test, build and lint it without guessing. */
function projectScripts(dir = process.cwd()) {
  try {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return Object.entries(scripts || {}).slice(0, 20).map(([k, v]) => `  - ${k}: ${String(v).slice(0, 120)}`);
  } catch { return []; }
}

function buildContextSummary() {
  const cwd = process.cwd();
  const rules = getProjectRules();
  let out = `Working directory: ${cwd}\nHome directory: ${os.homedir()}\n`;
  if (isBroadFolder(cwd)) {
    out += `Scope: the whole computer. The user has not picked a project folder and does not need to. Never ask them to choose or open one.
- A greeting, a question or an explanation is simply answered, without exploring the disk.
- When the task concerns existing files, find them yourself (find_files, search_files, list_dir on the likely folders: Desktop, Documents, projects) and move there with set_workdir.
- When you create something new and no place was given, use a new folder with a clear name (for example ${path.join('~', 'Deiza', 'nombre-del-proyecto')}), move there with set_workdir and say where it is.
`;
  } else {
    const git = getGitContext();
    const type = detectProjectType();
    const files = getProjectFiles();
    const scripts = projectScripts();
    if (type) out += `Project type: ${type}\n`;
    if (git.isGit) out += `Git branch: ${git.branch}\nGit status:\n${git.status}\n${git.log ? `Recent commits:\n${git.log}\n` : ''}`;
    if (scripts.length) out += `Project scripts:\n${scripts.join('\n')}\n`;
    if (files.length) out += `Files (partial):\n${files.map(f => `  - ${f}`).join('\n')}\n`;
  }
  for (const r of rules) out += `\nProject rules from ${r.file} (follow them):\n${r.content}\n`;
  return out;
}

module.exports = { isBroadFolder, getGitContext, getProjectFiles, getProjectRules, detectProjectType, projectScripts, buildContextSummary, IGNORED_DIRS, HOME_SKIP };
