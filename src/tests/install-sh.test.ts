import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, chmodSync, existsSync, statSync, lstatSync, readdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// We exercise install.sh through real bash, but replace every
// privileged side effect (apt, npm, systemctl, useradd, journalctl)
// with stub binaries on PATH that just log their argv to a file. The
// install.sh test hooks (CLAWD_INSTALL_SKIP_ROOT_CHECK,
// CLAWD_INSTALL_SKIP_USER_CREATE, CLAWD_INSTALL_PATH_PREFIX, …) keep
// every filesystem write under a tmp dir.

const REPO_ROOT = join(__dirname, '..', '..')
const INSTALL_SH = join(REPO_ROOT, 'install.sh')

interface Sandbox {
  dir: string
  stubsDir: string
  stubLog: string
  configDir: string
  configFile: string
  tokenFile: string
  serviceFile: string
  serviceHome: string
  systemdProbe: string
}

function makeSandbox(): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), 'clawd-install-'))
  const stubsDir = join(dir, 'stubs')
  const configDir = join(dir, 'etc', 'clawd-monitor-agent')
  const serviceHome = join(dir, 'var', 'lib', 'clawd-agent')
  const serviceFile = join(dir, 'etc', 'systemd', 'system', 'clawd-monitor-agent.service')
  const systemdProbe = join(dir, 'run', 'systemd', 'system')

  mkdirSync(stubsDir, { recursive: true })
  mkdirSync(systemdProbe, { recursive: true })
  // Pre-create the parents the script will write into so `mktemp` /
  // `cat >` don't trip on missing dirs. The install.sh path-creation
  // logic (`install -d`) covers most of these, but we want a clean
  // surface to assert against either way.
  mkdirSync(join(dir, 'etc', 'systemd', 'system'), { recursive: true })

  return {
    dir,
    stubsDir,
    stubLog: join(dir, 'stub.log'),
    configDir,
    configFile: join(configDir, 'config.json'),
    tokenFile: join(configDir, 'token'),
    serviceFile,
    serviceHome,
    systemdProbe,
  }
}

/**
 * Write a stub binary that logs its argv (one record per line) to
 * STUB_LOG and prints `stdout`. If `extraScript` is given, it runs
 * after the log line — useful for stubs that need to fake behavior
 * (e.g. `node --version`, `systemctl is-active`).
 */
function writeStub(
  sandbox: Sandbox,
  name: string,
  opts: { stdout?: string; exitCode?: number; extraScript?: string } = {},
): void {
  const path = join(sandbox.stubsDir, name)
  const exit = opts.exitCode ?? 0
  const stdout = opts.stdout ?? ''
  const extra = opts.extraScript ?? ''
  const body = [
    '#!/usr/bin/env bash',
    `printf '%s\\t%s\\n' "${name}" "$*" >> "$STUB_LOG"`,
    extra,
    stdout ? `printf '%s' ${JSON.stringify(stdout)}` : '',
    `exit ${exit}`,
  ].join('\n')
  writeFileSync(path, body)
  chmodSync(path, 0o755)
}

function defaultStubs(sandbox: Sandbox): void {
  // Fresh-node baseline: pretend node 20 is already installed so the
  // installer skips the NodeSource path. The script calls both
  // `node --version` (string "v20.10.0") AND `node -p ...` (numeric
  // major "20"), so the stub must distinguish them.
  writeStub(sandbox, 'node', {
    extraScript: `
case "$1" in
  --version) echo v20.10.0; exit 0 ;;
  -p)        echo 20;        exit 0 ;;
esac
exit 0
`,
  })
  writeStub(sandbox, 'npm')
  writeStub(sandbox, 'systemctl', {
    extraScript: `
case "$1" in
  is-active)
    # Simulate the unit reaching active immediately so the verify loop
    # doesn't sleep through the whole timeout.
    exit 0
    ;;
esac
`,
  })
  writeStub(sandbox, 'journalctl', { stdout: 'Apr 26 12:00:00 host clawd[1]: [agent] auth ok\n' })
  writeStub(sandbox, 'apt-get')
  writeStub(sandbox, 'curl')
  writeStub(sandbox, 'useradd')
  writeStub(sandbox, 'usermod')
  writeStub(sandbox, 'getent', { exitCode: 1 }) // pretend no `docker` group
  writeStub(sandbox, 'id', {
    extraScript: `
if [ "$1" = "-u" ]; then echo 0; exit 0; fi
if [ "$1" = "-nG" ]; then echo ""; exit 0; fi
exit 0
`,
  })
  writeStub(sandbox, 'install', {
    extraScript: `
# Defer to the real /usr/bin/install for actual mkdir behavior; we
# only need the log line for assertion. -o/-g chown args are dropped
# because the test runs unprivileged.
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    -o|-g) shift 2 ;;
    *) args+=("$1"); shift ;;
  esac
done
exec /usr/bin/install "\${args[@]}"
`,
  })
  // The install.sh resolves \`command -v clawd-monitor-agent\` after npm
  // returns; we provide a dummy on PATH so that succeeds. Its --help
  // output decides whether the installer treats it as an agent that
  // supports --token-file.
  writeStub(sandbox, 'clawd-monitor-agent', { stdout: AGENT_HELP_WITH_GATEWAY_TOKEN_FILE })
}

// An agent with --token-file but without --gateway-token-file (a release between the two).
const AGENT_HELP_WITH_TOKEN_FILE = 'Options:\n  --token-file <path>  File holding the agent token\n  --token <token>      deprecated\n'
const AGENT_HELP_WITH_GATEWAY_TOKEN_FILE = AGENT_HELP_WITH_TOKEN_FILE + '  --gateway-token-file <path>  File holding the gateway token\n'
const AGENT_HELP_WITHOUT_TOKEN_FILE = 'Options:\n  --token <token>      Agent authentication token (required)\n'

function runInstall(
  sandbox: Sandbox,
  args: string[],
  envOverrides: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
  const env: Record<string, string> = {
    PATH: `${sandbox.stubsDir}:/usr/bin:/bin`,
    HOME: sandbox.dir,
    STUB_LOG: sandbox.stubLog,
    CLAWD_INSTALL_SKIP_ROOT_CHECK: '1',
    CLAWD_INSTALL_SKIP_USER_CREATE: '1',
    CLAWD_INSTALL_CONFIG_DIR: sandbox.configDir,
    CLAWD_INSTALL_SERVICE_FILE: sandbox.serviceFile,
    CLAWD_INSTALL_SERVICE_HOME: sandbox.serviceHome,
    CLAWD_INSTALL_SYSTEMD_PROBE: sandbox.systemdProbe,
    CLAWD_INSTALL_VERIFY_TIMEOUT: '2',
    ...envOverrides,
  }

  const result = spawnSync('bash', [INSTALL_SH, ...args], {
    env,
    encoding: 'utf-8',
    timeout: 30_000,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

function readStubLog(sandbox: Sandbox): string[] {
  if (!existsSync(sandbox.stubLog)) return []
  return readFileSync(sandbox.stubLog, 'utf-8').trim().split('\n').filter(Boolean)
}

/** Temporary files the installer creates next to the config: mktemp suffix of six characters. */
function tempLeftovers(sandbox: Sandbox): string[] {
  if (!existsSync(sandbox.configDir)) return []
  return readdirSync(sandbox.configDir).filter((n) => /^(token|gateway-token|config\.json)\.[A-Za-z0-9]{6}$/.test(n))
}

describe('install.sh', () => {
  let sandbox: Sandbox

  beforeEach(() => {
    sandbox = makeSandbox()
    defaultStubs(sandbox)
  })

  afterEach(() => {
    rmSync(sandbox.dir, { recursive: true, force: true })
  })

  describe('arg parsing', () => {
    it('exits non-zero with an error when --server is missing', () => {
      const r = runInstall(sandbox, ['--token', 'abc'])
      expect(r.status).not.toBe(0)
      expect(r.stderr).toContain('--server is required')
    })

    it('exits non-zero with an error when --token is missing', () => {
      const r = runInstall(sandbox, ['--server', 'wss://example'])
      expect(r.status).not.toBe(0)
      expect(r.stderr).toContain('an agent token is required')
    })

    it('rejects unknown flags with a clear message', () => {
      const r = runInstall(sandbox, ['--server', 'wss://x', '--token', 't', '--bogus', 'v'])
      expect(r.status).not.toBe(0)
      expect(r.stderr).toContain('unknown argument')
    })

    it('rejects a non-numeric --interval naming the bounds', () => {
      const r = runInstall(sandbox, ['--server', 'wss://x', '--token', 't', '--interval', 'abc'])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('--interval must be a whole number of ms between 1000 and 2147483647 (got: abc)')
    })

    it('rejects an --interval above 2147483647 naming the bounds', () => {
      const r = runInstall(sandbox, ['--server', 'wss://x', '--token', 't', '--interval', '3000000000'])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('between 1000 and 2147483647 (got: 3000000000)')
    })

    it('rejects an --interval one above the maximum and a very long digit string', () => {
      for (const value of ['2147483648', '99999999999999999999999']) {
        const r = runInstall(sandbox, ['--server', 'wss://x', '--token', 't', '--interval', value])
        expect(r.status, value).toBe(1)
        expect(r.stderr, value).toContain(`(got: ${value})`)
      }
    })

    it('rejects a decimal or signed --interval', () => {
      for (const value of ['5.5', '-5', '1e4']) {
        const r = runInstall(sandbox, ['--server', 'wss://x', '--token', 't', '--interval', value])
        expect(r.status, value).toBe(1)
        expect(r.stderr, value).toContain(`(got: ${value})`)
      }
    })

    it('accepts the maximum and a value below 1000 (raised with a warning) without an --interval error', () => {
      const max = runInstall(sandbox, ['--server', 'wss://x', '--token', 't', '--interval', '2147483647'])
      expect(max.stderr).not.toContain('--interval must be')
      const low = runInstall(sandbox, ['--server', 'wss://x', '--token', 't', '--interval', '999'])
      expect(low.stderr).not.toContain('--interval must be')
      expect(low.stderr).toContain('--interval 999 is below the minimum, using 1000')
    })

    it('a trailing value flag without a value is a usage error, not an ERR-trap abort', () => {
      for (const flag of ['--interval', '--name']) {
        const r = runInstall(sandbox, ['--server', 'wss://x', '--token', 't', flag])
        expect(r.status, flag).toBe(1)
        expect(r.stderr, flag).toContain(`${flag} needs a value`)
        expect(r.stderr, flag).not.toContain('installer aborted')
        expect(r.stderr, flag).not.toContain('empty string')
      }
    })

    it('an explicitly empty value is an error for --interval and one other value flag', () => {
      for (const flag of ['--interval', '--name']) {
        const r = runInstall(sandbox, ['--server', 'wss://x', '--token', 't', flag, ''])
        expect(r.status, flag).toBe(1)
        expect(r.stderr, flag).toContain(`${flag} needs a value (got an empty string)`)
      }
    })

    it('--help prints usage and exits 0', () => {
      // --help short-circuits before the strict --server/--token check.
      const r = spawnSync('bash', [INSTALL_SH, '--help'], { encoding: 'utf-8' })
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('Usage: install.sh')
    })
  })

  describe('happy path', () => {
    // install.sh:114 hard-gates on `uname -s = Linux` before it does
    // anything else, so these cases can only exercise real behavior
    // on Linux; on macOS they'd just assert on the "only Linux is
    // supported" bail-out instead.
    it.skipIf(process.platform !== 'linux')('writes config + unit file and starts the service', () => {
      const r = runInstall(sandbox, [
        '--server', 'wss://clawd-monitor.example',
        '--token', 'super-secret-token',
        '--name', 'my-vps-01',
      ])
      expect(r.status, `stdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(0)

      // Config file written; the token is in its own file, not in the config.
      expect(existsSync(sandbox.configFile)).toBe(true)
      const cfg = JSON.parse(readFileSync(sandbox.configFile, 'utf-8'))
      expect(cfg.server).toBe('wss://clawd-monitor.example')
      expect(cfg.token).toBeUndefined()
      expect(readFileSync(sandbox.tokenFile, 'utf-8')).toBe('super-secret-token\n')
      expect(cfg.name).toBe('my-vps-01')
      expect(cfg.gateway.url).toBe('http://localhost:18789')

      // Unit file written.
      expect(existsSync(sandbox.serviceFile)).toBe(true)
      const unit = readFileSync(sandbox.serviceFile, 'utf-8')
      expect(unit).toContain('User=clawd-agent')
      expect(unit).toContain(
        `ExecStart=${sandbox.stubsDir}/clawd-monitor-agent --config ${sandbox.configFile} --token-file ${sandbox.tokenFile}\n`,
      )
      expect(unit).toContain('Restart=always')
      // Hardening flags must be present.
      expect(unit).toContain('NoNewPrivileges=true')
      expect(unit).toContain('ProtectSystem=strict')

      // Service was activated.
      const log = readStubLog(sandbox)
      expect(log).toContain('systemctl\tdaemon-reload')
      expect(log).toContain('systemctl\tenable clawd-monitor-agent')
      expect(log).toContain('systemctl\trestart clawd-monitor-agent')
    })

    it.skipIf(process.platform !== 'linux')('writes a valid --interval to intervalMs, leading zeros stripped', () => {
      const r = runInstall(sandbox, [
        '--server', 'wss://clawd-monitor.example',
        '--token', 'super-secret-token',
        '--interval', '0007500',
      ])
      expect(r.status, `stdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(0)
      const cfg = JSON.parse(readFileSync(sandbox.configFile, 'utf-8'))
      expect(cfg.intervalMs).toBe(7500)
    })

    it.skipIf(process.platform !== 'linux')('writes 1000 for an --interval below the minimum', () => {
      for (const value of ['0999', '0']) {
        rmSync(sandbox.configFile, { force: true })
        const r = runInstall(sandbox, [
          '--server', 'wss://clawd-monitor.example',
          '--token', 'super-secret-token',
          '--interval', value,
        ])
        expect(r.status, `${value}: stdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(0)
        const cfg = JSON.parse(readFileSync(sandbox.configFile, 'utf-8'))
        expect(cfg.intervalMs, value).toBe(1000)
      }
    })

    // Linux-only for the same reason as above (install.sh:114).
    it.skipIf(process.platform !== 'linux')('the unit file does NOT embed the token', () => {
      runInstall(sandbox, [
        '--server', 'wss://x',
        '--token', 'NEVER_IN_UNIT_FILE_xyz',
      ])
      const unit = readFileSync(sandbox.serviceFile, 'utf-8')
      expect(unit).not.toContain('NEVER_IN_UNIT_FILE_xyz')
    })

    it('does not echo the token to stdout or stderr', () => {
      const r = runInstall(sandbox, [
        '--server', 'wss://x',
        '--token', 'SECRET_TOKEN_xyz_must_not_leak',
      ])
      expect(r.stdout).not.toContain('SECRET_TOKEN_xyz_must_not_leak')
      expect(r.stderr).not.toContain('SECRET_TOKEN_xyz_must_not_leak')
    })

    // Linux-only: install.sh:114 gate, plus this test's assertion uses
    // GNU `stat -c` (not available as-is on macOS/BSD stat).
    it.skipIf(process.platform !== 'linux')('config file is mode 0640', () => {
      runInstall(sandbox, ['--server', 'wss://x', '--token', 't'])
      const stat = execFileSync('stat', ['-c', '%a', sandbox.configFile], { encoding: 'utf-8' }).trim()
      expect(stat).toBe('640')
    })
  })

  // Every case here runs the installer to completion, which install.sh:114
  // hard-gates on `uname -s = Linux` before doing anything else.
  describe.skipIf(process.platform !== 'linux')('idempotency', () => {
    it('re-running with the same args restarts the service without leaking state', () => {
      const args = ['--server', 'wss://x', '--token', 'first-token']
      const first = runInstall(sandbox, args)
      expect(first.status).toBe(0)
      const second = runInstall(sandbox, args)
      expect(second.status).toBe(0)

      const log = readStubLog(sandbox)
      // restart command should appear twice — once per run.
      const restarts = log.filter((l) => l === 'systemctl\trestart clawd-monitor-agent')
      expect(restarts.length).toBe(2)
    })

    it('re-running with a different --token rotates the token in the token file', () => {
      runInstall(sandbox, ['--server', 'wss://x', '--token', 'token-A'])
      expect(readFileSync(sandbox.tokenFile, 'utf-8')).toBe('token-A\n')

      runInstall(sandbox, ['--server', 'wss://x', '--token', 'token-B'])
      expect(readFileSync(sandbox.tokenFile, 'utf-8')).toBe('token-B\n')
    })
  })

  // Every case runs the installer to completion, which install.sh gates on
  // `uname -s = Linux` (see above).
  describe.skipIf(process.platform !== 'linux')('token input', () => {
    const SERVER = ['--server', 'wss://x']
    const ENV = 'CLAWD_AGENT_TOKEN'

    function writeTokenFile(content: string, mode = 0o600): string {
      const p = join(sandbox.dir, 'supplied-token')
      writeFileSync(p, content)
      chmodSync(p, mode)
      return p
    }
    const stored = () => readFileSync(sandbox.tokenFile, 'utf-8').trim()

    // Each source alone.
    it('takes the token from --token-file alone', () => {
      const r = runInstall(sandbox, [...SERVER, '--token-file', writeTokenFile('from-file\n')])
      expect(r.status, r.stderr).toBe(0)
      expect(stored()).toBe('from-file')
      expect(r.stderr).not.toContain('deprecated')
    })
    it('takes the token from the environment variable alone', () => {
      const r = runInstall(sandbox, SERVER, { [ENV]: 'from-env' })
      expect(r.status, r.stderr).toBe(0)
      expect(stored()).toBe('from-env')
      expect(r.stderr).not.toContain('deprecated')
    })
    it('takes the token from --token alone, with a deprecation warning', () => {
      const r = runInstall(sandbox, [...SERVER, '--token', 'from-flag'])
      expect(r.status, r.stderr).toBe(0)
      expect(stored()).toBe('from-flag')
      expect(r.stderr).toContain('--token is deprecated')
      expect(r.stderr).not.toContain('from-flag')
    })

    // Several together: the higher one wins.
    it('--token-file beats the environment variable and --token', () => {
      const r = runInstall(sandbox, [...SERVER, '--token', 'from-flag', '--token-file', writeTokenFile('from-file')], { [ENV]: 'from-env' })
      expect(r.status, r.stderr).toBe(0)
      expect(stored()).toBe('from-file')
      expect(r.stderr).toContain('--token is deprecated')
    })
    it('--token-file beats the environment variable', () => {
      runInstall(sandbox, [...SERVER, '--token-file', writeTokenFile('from-file')], { [ENV]: 'from-env' })
      expect(stored()).toBe('from-file')
    })
    it('the environment variable beats --token', () => {
      const r = runInstall(sandbox, [...SERVER, '--token', 'from-flag'], { [ENV]: 'from-env' })
      expect(stored()).toBe('from-env')
      expect(r.stderr).toContain('--token is deprecated')
    })

    // Empty versus absent.
    it('an empty or blank environment variable counts as unset', () => {
      const withFlag = runInstall(sandbox, [...SERVER, '--token', 'from-flag'], { [ENV]: '' })
      expect(withFlag.status, withFlag.stderr).toBe(0)
      expect(stored()).toBe('from-flag')
      const alone = runInstall(sandbox, SERVER, { [ENV]: '  ' })
      expect(alone.status).toBe(1)
      expect(alone.stderr).toContain('an agent token is required')
    })
    it('an empty token file is an error and does not fall through to the environment variable', () => {
      const r = runInstall(sandbox, [...SERVER, '--token-file', writeTokenFile('\n')], { [ENV]: 'from-env' })
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('is empty')
      expect(existsSync(sandbox.tokenFile)).toBe(false)
    })
    it('a whitespace-only token file is an error, like an empty one', () => {
      const r = runInstall(sandbox, [...SERVER, '--token-file', writeTokenFile('  \t \r\n')], { [ENV]: 'from-env' })
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('is empty')
      expect(existsSync(sandbox.tokenFile)).toBe(false)
    })
    it('trims the token from a token file (spaces, tab, CR) and stores it with a single newline', () => {
      const r = runInstall(sandbox, [...SERVER, '--token-file', writeTokenFile('  tok \r\n')])
      expect(r.status, r.stderr).toBe(0)
      expect(readFileSync(sandbox.tokenFile, 'utf-8')).toBe('tok\n')
    })
    it('takes only the first line of a token file', () => {
      const r = runInstall(sandbox, [...SERVER, '--token-file', writeTokenFile('first\nsecond\n')])
      expect(r.status, r.stderr).toBe(0)
      expect(readFileSync(sandbox.tokenFile, 'utf-8')).toBe('first\n')
    })
    it('a missing token file is an error and does not fall through', () => {
      const r = runInstall(sandbox, [...SERVER, '--token-file', join(sandbox.dir, 'nope')], { [ENV]: 'from-env' })
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('is not a readable file')
    })
    it('no token anywhere is an error naming the three inputs', () => {
      const r = runInstall(sandbox, SERVER)
      expect(r.status).toBe(1)
      expect(r.stderr).toMatch(/--token-file.*CLAWD_AGENT_TOKEN.*--token/)
    })

    // Where the token ends up.
    it('writes the token file with mode 0600 and keeps the token out of config.json and the unit', () => {
      runInstall(sandbox, SERVER, { [ENV]: 'TOKEN_ONLY_IN_TOKEN_FILE' })
      expect(statSync(sandbox.tokenFile).mode & 0o777).toBe(0o600)
      expect(readFileSync(sandbox.configFile, 'utf-8')).not.toContain('TOKEN_ONLY_IN_TOKEN_FILE')
      const unit = readFileSync(sandbox.serviceFile, 'utf-8')
      expect(unit).not.toContain('TOKEN_ONLY_IN_TOKEN_FILE')
      expect(unit).toContain(`--token-file ${sandbox.tokenFile}`)
      expect(unit).not.toMatch(/--token /)
    })
    it('the token never reaches the argv of any command the installer starts, or its output, for file and environment input', () => {
      for (const [label, args, env] of [
        ['file', [...SERVER, '--token-file', writeTokenFile('NEVER_IN_ARGV_1')], {}],
        ['env', SERVER, { [ENV]: 'NEVER_IN_ARGV_2' }],
      ] as const) {
        rmSync(sandbox.stubLog, { force: true })
        const r = runInstall(sandbox, [...args], { ...env })
        expect(r.status, `${label}: ${r.stderr}`).toBe(0)
        expect(readFileSync(sandbox.stubLog, 'utf-8'), label).not.toContain('NEVER_IN_ARGV')
        expect(r.stdout + r.stderr, label).not.toContain('NEVER_IN_ARGV')
      }
    })
    it('commands the installer starts do not inherit the environment variable', () => {
      // npm stands in for npm, apt-get and curl: all run after the token is read.
      writeStub(sandbox, 'npm', { extraScript: `printf 'npm-env\\t%s\\n' "\${${ENV}-unset}" >> "$STUB_LOG"` })
      const r = runInstall(sandbox, SERVER, { [ENV]: 'MUST_NOT_BE_INHERITED' })
      expect(r.status, r.stderr).toBe(0)
      const log = readStubLog(sandbox)
      expect(log).toContain('npm-env\tunset')
      expect(log.join('\n')).not.toContain('MUST_NOT_BE_INHERITED')
    })
    it('rotates the token file when re-run with a different environment token', () => {
      runInstall(sandbox, SERVER, { [ENV]: 'token-A' })
      runInstall(sandbox, SERVER, { [ENV]: 'token-B' })
      expect(stored()).toBe('token-B')
    })
    it('warns about a --token-file that other users can read, and still installs', () => {
      const r = runInstall(sandbox, [...SERVER, '--token-file', writeTokenFile('from-file', 0o644)])
      expect(r.status, r.stderr).toBe(0)
      expect(r.stderr).toContain('accessible to other users')
    })
    it('does not warn about a --token-file with mode 0600 or 0640', () => {
      for (const mode of [0o600, 0o640]) {
        const r = runInstall(sandbox, [...SERVER, '--token-file', writeTokenFile('from-file', mode)])
        expect(r.stderr, mode.toString(8)).not.toContain('accessible to other users')
      }
    })

    // Order of the writes: a failure after the token file and the unit, at the
    // config step, must leave a host that still boots. A `mv` stub that refuses
    // to replace config.json simulates it.
    describe('a failure while replacing config.json', () => {
      beforeEach(() => {
        writeStub(sandbox, 'mv', {
          extraScript: `
for last in "$@"; do :; done
case "$last" in */config.json) echo "mv: simulated failure" >&2; exit 1 ;; esac
exec /bin/mv "$@"
`,
        })
        mkdirSync(sandbox.configDir, { recursive: true })
        writeFileSync(sandbox.configFile, JSON.stringify({ server: 'wss://x', token: 'old-token' }))
        mkdirSync(join(sandbox.dir, 'etc', 'systemd', 'system'), { recursive: true })
        writeFileSync(sandbox.serviceFile, `[Service]\nExecStart=/usr/bin/clawd-monitor-agent --config ${sandbox.configFile}\n`)
      })

      it('leaves the new unit pointing at a token file that already holds the new token (token-file layout)', () => {
        const r = runInstall(sandbox, SERVER, { [ENV]: 'new-token' })
        expect(r.status).not.toBe(0)
        expect(readFileSync(sandbox.tokenFile, 'utf-8').trim()).toBe('new-token')
        expect(readFileSync(sandbox.serviceFile, 'utf-8')).toContain(`--token-file ${sandbox.tokenFile}`)
        // config.json is the old one: still has a token, so the old unit would boot too.
        expect(JSON.parse(readFileSync(sandbox.configFile, 'utf-8')).token).toBe('old-token')
      })

      it('keeps the earlier token file while the config is not replaced yet (older agent layout)', () => {
        writeStub(sandbox, 'clawd-monitor-agent', { stdout: AGENT_HELP_WITHOUT_TOKEN_FILE })
        writeFileSync(sandbox.tokenFile, 'earlier-token\n')
        const r = runInstall(sandbox, SERVER, { [ENV]: 'new-token' })
        expect(r.status).not.toBe(0)
        expect(readFileSync(sandbox.tokenFile, 'utf-8').trim()).toBe('earlier-token')
        expect(JSON.parse(readFileSync(sandbox.configFile, 'utf-8')).token).toBe('old-token')
      })
    })

    describe('a failure while replacing config.json, previous install in the token-file layout, older agent now', () => {
      it('leaves the previous unit (with --token-file) and the token file untouched', () => {
        writeStub(sandbox, 'mv', {
          extraScript: `
for last in "$@"; do :; done
case "$last" in */config.json) echo "mv: simulated failure" >&2; exit 1 ;; esac
exec /bin/mv "$@"
`,
        })
        writeStub(sandbox, 'clawd-monitor-agent', { stdout: AGENT_HELP_WITHOUT_TOKEN_FILE })
        const previousUnit = `[Service]\nExecStart=/usr/bin/clawd-monitor-agent --config ${sandbox.configFile} --token-file ${sandbox.tokenFile}\n`
        mkdirSync(sandbox.configDir, { recursive: true })
        writeFileSync(sandbox.configFile, JSON.stringify({ server: 'wss://x' }))
        writeFileSync(sandbox.tokenFile, 'previous-token\n')
        mkdirSync(join(sandbox.dir, 'etc', 'systemd', 'system'), { recursive: true })
        writeFileSync(sandbox.serviceFile, previousUnit)

        const r = runInstall(sandbox, SERVER, { [ENV]: 'new-token' })
        expect(r.status).not.toBe(0)
        // The config (no token) was not replaced, so the unit must still read the token file.
        expect(readFileSync(sandbox.serviceFile, 'utf-8')).toBe(previousUnit)
        expect(readFileSync(sandbox.tokenFile, 'utf-8').trim()).toBe('previous-token')
        expect(JSON.parse(readFileSync(sandbox.configFile, 'utf-8')).token).toBeUndefined()
      })
    })

    // Compatibility: the installer is served from master, the agent package is
    // released separately, so an agent without --token-file must still install.
    describe('an installed agent that predates --token-file', () => {
      beforeEach(() => {
        writeStub(sandbox, 'clawd-monitor-agent', { stdout: AGENT_HELP_WITHOUT_TOKEN_FILE })
      })
      it('keeps the token in config.json and passes only --config in the unit', () => {
        const r = runInstall(sandbox, SERVER, { [ENV]: 'legacy-token' })
        expect(r.status, r.stderr).toBe(0)
        expect(JSON.parse(readFileSync(sandbox.configFile, 'utf-8')).token).toBe('legacy-token')
        expect(existsSync(sandbox.tokenFile)).toBe(false)
        const unit = readFileSync(sandbox.serviceFile, 'utf-8')
        expect(unit).toContain(`ExecStart=${sandbox.stubsDir}/clawd-monitor-agent --config ${sandbox.configFile}\n`)
        expect(unit).not.toContain('--token-file')
        expect(unit).not.toContain('legacy-token')
        expect(r.stderr).toContain('does not support --token-file yet')
      })
      it('removes a token file left by an earlier install', () => {
        mkdirSync(sandbox.configDir, { recursive: true })
        writeFileSync(sandbox.tokenFile, 'stale-token\n')
        runInstall(sandbox, SERVER, { [ENV]: 'legacy-token' })
        expect(existsSync(sandbox.tokenFile)).toBe(false)
      })
    })
  })

  // The gateway token gets the same treatment as the agent token: a file of its
  // own (mode 0600), the unit points at it, nothing on a command line.
  describe.skipIf(process.platform !== 'linux')('gateway token input', () => {
    const SERVER = ['--server', 'wss://x']
    const ENV = 'CLAWD_AGENT_TOKEN'
    const gatewayTokenFile = () => join(sandbox.configDir, 'gateway-token')

    function writeSuppliedGateway(content: string, mode = 0o600): string {
      const p = join(sandbox.dir, 'supplied-gateway-token')
      writeFileSync(p, content)
      chmodSync(p, mode)
      return p
    }
    const install = (args: string[] = [], env: Record<string, string> = {}) =>
      runInstall(sandbox, [...SERVER, ...args], { [ENV]: 'agent-token', ...env })
    const stored = () => readFileSync(gatewayTokenFile(), 'utf-8')
    const config = () => JSON.parse(readFileSync(sandbox.configFile, 'utf-8'))

    // Each source alone.
    it('--gateway-token-file alone: copied to a 0600 file, the unit references that file', () => {
      const r = install(['--gateway-token-file', writeSuppliedGateway('gw-from-file\n')])
      expect(r.status, r.stderr).toBe(0)
      expect(stored()).toBe('gw-from-file\n')
      expect(statSync(gatewayTokenFile()).mode & 0o777).toBe(0o600)
      expect(r.stderr).not.toContain('deprecated')
      expect(r.stdout).toContain(`Gateway token: ${gatewayTokenFile()}`)
      const unit = readFileSync(sandbox.serviceFile, 'utf-8')
      expect(unit).toContain(
        `ExecStart=${sandbox.stubsDir}/clawd-monitor-agent --config ${sandbox.configFile} --token-file ${sandbox.tokenFile} --gateway-token-file ${gatewayTokenFile()}\n`,
      )
      expect(unit).not.toContain('gw-from-file')
      expect(unit).not.toMatch(/--gateway-token /)
    })
    it('--gateway-token alone: deprecation warning, same file layout, value not in config.json or the unit', () => {
      const r = install(['--gateway-token', 'gw-from-flag'])
      expect(r.status, r.stderr).toBe(0)
      expect(r.stderr).toContain('--gateway-token is deprecated')
      expect(r.stderr).not.toContain('gw-from-flag')
      expect(stored()).toBe('gw-from-flag\n')
      expect(statSync(gatewayTokenFile()).mode & 0o777).toBe(0o600)
      expect(config().gateway.token).toBeUndefined()
      const unit = readFileSync(sandbox.serviceFile, 'utf-8')
      expect(unit).toContain(`--gateway-token-file ${gatewayTokenFile()}\n`)
      expect(unit).not.toContain('gw-from-flag')
      expect(readFileSync(sandbox.configFile, 'utf-8')).not.toContain('gw-from-flag')
    })
    it('no gateway token: no file, no flag in the unit, no gateway.token in config.json', () => {
      const r = install()
      expect(r.status, r.stderr).toBe(0)
      expect(existsSync(gatewayTokenFile())).toBe(false)
      expect(readFileSync(sandbox.serviceFile, 'utf-8')).not.toContain('--gateway-token-file')
      expect(config().gateway.token).toBeUndefined()
      expect(config().gateway.url).toBe('http://localhost:18789')
    })

    // Several together: the file wins.
    it('--gateway-token-file beats --gateway-token (which still warns)', () => {
      const r = install(['--gateway-token', 'gw-from-flag', '--gateway-token-file', writeSuppliedGateway('gw-from-file')])
      expect(r.status, r.stderr).toBe(0)
      expect(stored()).toBe('gw-from-file\n')
      expect(r.stderr).toContain('--gateway-token is deprecated')
    })

    // The installer ignores OPENCLAW_GATEWAY_TOKEN of the host.
    it('an OPENCLAW_GATEWAY_TOKEN in the installer environment is not picked up', () => {
      const r = install([], { OPENCLAW_GATEWAY_TOKEN: 'ambient-gw' })
      expect(r.status, r.stderr).toBe(0)
      expect(existsSync(gatewayTokenFile())).toBe(false)
      expect(readFileSync(sandbox.configFile, 'utf-8')).not.toContain('ambient-gw')
      expect(readFileSync(sandbox.serviceFile, 'utf-8')).not.toContain('ambient-gw')
    })

    // Empty versus absent.
    it('an empty gateway token file is an error and writes nothing', () => {
      const r = install(['--gateway-token-file', writeSuppliedGateway('\n'), '--gateway-token', 'gw-from-flag'])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('--gateway-token-file')
      expect(r.stderr).toContain('is empty')
      expect(existsSync(gatewayTokenFile())).toBe(false)
      expect(existsSync(sandbox.configFile)).toBe(false)
    })
    it('a whitespace-only gateway token file is an error, like an empty one', () => {
      const r = install(['--gateway-token-file', writeSuppliedGateway('  \t \r\n')])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('--gateway-token-file')
      expect(r.stderr).toContain('is empty')
      expect(existsSync(gatewayTokenFile())).toBe(false)
    })
    it('trims the gateway token from its file (spaces, tab, CR) and stores it with a single newline', () => {
      const r = install(['--gateway-token-file', writeSuppliedGateway('  gw \r\n')])
      expect(r.status, r.stderr).toBe(0)
      expect(stored()).toBe('gw\n')
    })
    it('takes only the first line of a gateway token file', () => {
      const r = install(['--gateway-token-file', writeSuppliedGateway('first\nsecond\n')])
      expect(r.status, r.stderr).toBe(0)
      expect(stored()).toBe('first\n')
    })
    it('a missing gateway token file is an error and does not fall through to --gateway-token', () => {
      const r = install(['--gateway-token-file', join(sandbox.dir, 'nope'), '--gateway-token', 'gw-from-flag'])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('--gateway-token-file')
      expect(r.stderr).toContain('is not a readable file')
      expect(existsSync(gatewayTokenFile())).toBe(false)
    })
    it('an empty --gateway-token is a usage error', () => {
      const r = install(['--gateway-token', ''])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('--gateway-token needs a value (got an empty string)')
    })
    it('--gateway-token-file without a value is a usage error', () => {
      const r = runInstall(sandbox, [...SERVER, '--token', 't', '--gateway-token-file'])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('--gateway-token-file needs a value')
      expect(r.stderr).not.toContain('installer aborted')
    })

    // Where the token ends up.
    it('keeps the two tokens in their own files', () => {
      install(['--gateway-token-file', writeSuppliedGateway('GW_ONLY_HERE')], { [ENV]: 'AGENT_ONLY_HERE' })
      expect(readFileSync(sandbox.tokenFile, 'utf-8')).toBe('AGENT_ONLY_HERE\n')
      expect(stored()).toBe('GW_ONLY_HERE\n')
    })
    it('the gateway token never reaches the argv of any command the installer starts, or its output (file input)', () => {
      const r = install(['--gateway-token-file', writeSuppliedGateway('GW_NEVER_IN_ARGV')])
      expect(r.status, r.stderr).toBe(0)
      expect(readFileSync(sandbox.stubLog, 'utf-8')).not.toContain('GW_NEVER_IN_ARGV')
      expect(r.stdout + r.stderr).not.toContain('GW_NEVER_IN_ARGV')
    })
    it('warns about a --gateway-token-file that other users can read, and still installs', () => {
      const r = install(['--gateway-token-file', writeSuppliedGateway('gw', 0o644)])
      expect(r.status, r.stderr).toBe(0)
      expect(r.stderr).toContain('--gateway-token-file')
      expect(r.stderr).toContain('accessible to other users')
    })
    it('does not warn about a --gateway-token-file with mode 0600 or 0640', () => {
      for (const mode of [0o600, 0o640]) {
        const r = install(['--gateway-token-file', writeSuppliedGateway('gw', mode)])
        expect(r.stderr, mode.toString(8)).not.toContain('accessible to other users')
      }
    })

    // Re-runs.
    it('rotates the gateway token file on a re-run with a different token', () => {
      install(['--gateway-token-file', writeSuppliedGateway('gw-A')])
      install(['--gateway-token-file', writeSuppliedGateway('gw-B')])
      expect(stored()).toBe('gw-B\n')
    })
    it('a re-run without a gateway token removes the file of the earlier run and the flag from the unit', () => {
      install(['--gateway-token-file', writeSuppliedGateway('gw-A')])
      expect(existsSync(gatewayTokenFile())).toBe(true)
      const r = install()
      expect(r.status, r.stderr).toBe(0)
      expect(existsSync(gatewayTokenFile())).toBe(false)
      expect(readFileSync(sandbox.serviceFile, 'utf-8')).not.toContain('--gateway-token-file')
    })
    it('upgrade: a gateway token that an earlier install kept in config.json moves to the file', () => {
      mkdirSync(sandbox.configDir, { recursive: true })
      writeFileSync(sandbox.configFile, JSON.stringify({ server: 'wss://x', gateway: { url: 'http://localhost:18789', token: 'gw-old-in-config' } }))
      const r = install(['--gateway-token-file', writeSuppliedGateway('gw-old-in-config')])
      expect(r.status, r.stderr).toBe(0)
      expect(readFileSync(sandbox.configFile, 'utf-8')).not.toContain('gw-old-in-config')
      expect(stored()).toBe('gw-old-in-config\n')
    })

    // Compatibility: an agent release that has --token-file but not --gateway-token-file.
    describe('an installed agent that predates --gateway-token-file', () => {
      beforeEach(() => {
        writeStub(sandbox, 'clawd-monitor-agent', { stdout: AGENT_HELP_WITH_TOKEN_FILE })
      })
      it('keeps the gateway token in config.json, warns, and leaves --gateway-token-file out of the unit', () => {
        const r = install(['--gateway-token-file', writeSuppliedGateway('gw-legacy')])
        expect(r.status, r.stderr).toBe(0)
        expect(r.stderr).toContain('does not support --gateway-token-file yet')
        expect(r.stdout).toContain('Gateway token: inside the config file')
        expect(config().gateway.token).toBe('gw-legacy')
        expect(existsSync(gatewayTokenFile())).toBe(false)
        const unit = readFileSync(sandbox.serviceFile, 'utf-8')
        expect(unit).not.toContain('--gateway-token-file')
        expect(unit).not.toContain('gw-legacy')
        // The agent token still uses its file.
        expect(unit).toContain(`--token-file ${sandbox.tokenFile}`)
      })
      it('without a gateway token it neither warns nor writes one', () => {
        const r = install()
        expect(r.status, r.stderr).toBe(0)
        expect(r.stderr).not.toContain('--gateway-token-file')
        expect(config().gateway.token).toBeUndefined()
      })
      it('removes a gateway token file left by an earlier install', () => {
        mkdirSync(sandbox.configDir, { recursive: true })
        writeFileSync(gatewayTokenFile(), 'stale\n')
        install(['--gateway-token', 'gw-legacy'])
        expect(existsSync(gatewayTokenFile())).toBe(false)
      })
    })

    // Not a released combination, but it must not lose the gateway token.
    it('an agent that has --gateway-token-file but not --token-file still gets its gateway token file', () => {
      writeStub(sandbox, 'clawd-monitor-agent', { stdout: 'Options:\n  --token <token>  agent token\n  --gateway-token-file <path>  gateway token file\n' })
      const r = install(['--gateway-token-file', writeSuppliedGateway('gw-odd')])
      expect(r.status, r.stderr).toBe(0)
      expect(stored()).toBe('gw-odd\n')
      expect(readFileSync(sandbox.serviceFile, 'utf-8')).toContain(`--gateway-token-file ${gatewayTokenFile()}`)
      expect(config().gateway.token).toBeUndefined()
      expect(config().token).toBe('agent-token')
    })

    // Order: the file exists before the unit that reads it; a failure at the
    // config step leaves a host that still boots.
    describe('a failure while replacing config.json', () => {
      it('leaves the new unit pointing at a gateway token file that already holds the token, and the old config as it was', () => {
        writeStub(sandbox, 'mv', {
          extraScript: `
for last in "$@"; do :; done
case "$last" in */config.json) echo "mv: simulated failure" >&2; exit 1 ;; esac
exec /bin/mv "$@"
`,
        })
        mkdirSync(sandbox.configDir, { recursive: true })
        writeFileSync(sandbox.configFile, JSON.stringify({ server: 'wss://x', gateway: { token: 'gw-old' } }))
        const r = install(['--gateway-token-file', writeSuppliedGateway('gw-new')])
        expect(r.status).not.toBe(0)
        expect(stored()).toBe('gw-new\n')
        expect(readFileSync(sandbox.serviceFile, 'utf-8')).toContain(`--gateway-token-file ${gatewayTokenFile()}`)
        expect(config().gateway.token).toBe('gw-old')
      })
      it('does not touch the unit when the gateway token file cannot be put in place (the unit must never name a file that is missing)', () => {
        writeStub(sandbox, 'mv', {
          extraScript: `
for last in "$@"; do :; done
case "$last" in */gateway-token) echo "mv: simulated failure" >&2; exit 1 ;; esac
exec /bin/mv "$@"
`,
        })
        const previous = '[Service]\nExecStart=/usr/bin/previous\n'
        writeFileSync(sandbox.serviceFile, previous)
        const r = install(['--gateway-token-file', writeSuppliedGateway('gw-new')])
        expect(r.status).not.toBe(0)
        expect(readFileSync(sandbox.serviceFile, 'utf-8')).toBe(previous)
        expect(existsSync(gatewayTokenFile())).toBe(false)
        expect(tempLeftovers(sandbox)).toEqual([])
      })
      it('does not touch the unit when the agent token file cannot be put in place, and leaves no temporary file holding a token', () => {
        writeStub(sandbox, 'mv', {
          extraScript: `
for last in "$@"; do :; done
case "$last" in */token) echo "mv: simulated failure" >&2; exit 1 ;; esac
exec /bin/mv "$@"
`,
        })
        const previous = '[Service]\nExecStart=/usr/bin/previous\n'
        writeFileSync(sandbox.serviceFile, previous)
        const r = install(['--gateway-token-file', writeSuppliedGateway('gw-new')])
        expect(r.status).not.toBe(0)
        expect(readFileSync(sandbox.serviceFile, 'utf-8')).toBe(previous)
        expect(tempLeftovers(sandbox)).toEqual([])
      })
      it('leaves no temporary file holding a token when config.json cannot be replaced', () => {
        writeStub(sandbox, 'mv', {
          extraScript: `
for last in "$@"; do :; done
case "$last" in */config.json) echo "mv: simulated failure" >&2; exit 1 ;; esac
exec /bin/mv "$@"
`,
        })
        const r = install(['--gateway-token-file', writeSuppliedGateway('gw-new')])
        expect(r.status).not.toBe(0)
        expect(tempLeftovers(sandbox)).toEqual([])
      })
      it('keeps the gateway token file of the earlier run until the end (no gateway token this time)', () => {
        writeStub(sandbox, 'mv', {
          extraScript: `
for last in "$@"; do :; done
case "$last" in */config.json) echo "mv: simulated failure" >&2; exit 1 ;; esac
exec /bin/mv "$@"
`,
        })
        mkdirSync(sandbox.configDir, { recursive: true })
        writeFileSync(gatewayTokenFile(), 'gw-earlier\n')
        writeFileSync(sandbox.configFile, JSON.stringify({ server: 'wss://x' }))
        const r = install()
        expect(r.status).not.toBe(0)
        expect(stored()).toBe('gw-earlier\n')
      })
    })

    // Small robustness fixes in the same code.
    describe('replacing files in place', () => {
      it('writes into a token path that is a symlink to a directory by replacing the link, not by moving into the directory (all four files)', () => {
        mkdirSync(sandbox.configDir, { recursive: true })
        const elsewhere = join(sandbox.dir, 'elsewhere')
        mkdirSync(elsewhere)
        symlinkSync(elsewhere, sandbox.tokenFile)
        symlinkSync(elsewhere, gatewayTokenFile())
        symlinkSync(elsewhere, sandbox.configFile)
        symlinkSync(elsewhere, sandbox.serviceFile)
        const r = install(['--gateway-token-file', writeSuppliedGateway('gw-linked')])
        expect(r.status, r.stderr).toBe(0)
        expect(lstatSync(sandbox.tokenFile).isFile()).toBe(true)
        expect(lstatSync(gatewayTokenFile()).isFile()).toBe(true)
        expect(lstatSync(sandbox.configFile).isFile()).toBe(true)
        expect(lstatSync(sandbox.serviceFile).isFile()).toBe(true)
        expect(readdirSync(elsewhere)).toEqual([])
      })
      it('keeps the previous unit when moving the new one into place fails, and leaves no temporary file', () => {
        writeStub(sandbox, 'mv', {
          extraScript: `
for last in "$@"; do :; done
case "$last" in *.service) echo "mv: simulated failure" >&2; exit 1 ;; esac
exec /bin/mv "$@"
`,
        })
        const previous = '[Service]\nExecStart=/usr/bin/previous\n'
        writeFileSync(sandbox.serviceFile, previous)
        const r = install()
        expect(r.status).not.toBe(0)
        expect(readFileSync(sandbox.serviceFile, 'utf-8')).toBe(previous)
        expect(readdirSync(join(sandbox.dir, 'etc', 'systemd', 'system'))).toEqual(['clawd-monitor-agent.service'])
      })
      it('writes the unit with mode 0644', () => {
        install()
        expect(statSync(sandbox.serviceFile).mode & 0o777).toBe(0o644)
      })
    })
  })

  // Ownership of the files that hold secrets. The other cases run with
  // CLAWD_INSTALL_SKIP_USER_CREATE=1, which skips chown too; here the user
  // step runs against the stubs (id says the user exists, install drops -o/-g)
  // and a chown stub records what the installer asked for, without needing root.
  describe.skipIf(process.platform !== 'linux')('file ownership', () => {
    const chownLines = () => readStubLog(sandbox).filter((l) => l.startsWith('chown\t'))
    function runWithUser(args: string[], env: Record<string, string> = {}) {
      writeStub(sandbox, 'chown')
      const gw = join(sandbox.dir, 'supplied-gateway-token')
      writeFileSync(gw, 'gw-owned\n')
      return runInstall(sandbox, ['--server', 'wss://x', '--gateway-token-file', gw, ...args], {
        CLAWD_INSTALL_SKIP_USER_CREATE: '0',
        CLAWD_AGENT_TOKEN: 'agent-owned',
        ...env,
      })
    }

    it('chowns the agent token file and the gateway token file to the service user, and config.json to root:service user', () => {
      const r = runWithUser([])
      expect(r.status, r.stderr).toBe(0)
      const lines = chownLines()
      expect(lines.filter((l) => /^chown\tclawd-agent:clawd-agent .*\/token\.[A-Za-z0-9]{6}$/.test(l))).toHaveLength(1)
      expect(lines.filter((l) => /^chown\tclawd-agent:clawd-agent .*\/gateway-token\.[A-Za-z0-9]{6}$/.test(l))).toHaveLength(1)
      expect(lines.filter((l) => /^chown\troot:clawd-agent .*\/config\.json\.[A-Za-z0-9]{6}$/.test(l))).toHaveLength(1)
      expect(lines).toHaveLength(3)
    })
    it('uses the configured service user', () => {
      const r = runWithUser([], { CLAWD_INSTALL_SERVICE_USER: 'svc-other' })
      expect(r.status, r.stderr).toBe(0)
      const lines = chownLines()
      expect(lines.filter((l) => /^chown\tsvc-other:svc-other .*\/token\.[A-Za-z0-9]{6}$/.test(l))).toHaveLength(1)
      expect(lines.filter((l) => /^chown\tsvc-other:svc-other .*\/gateway-token\.[A-Za-z0-9]{6}$/.test(l))).toHaveLength(1)
      expect(lines.filter((l) => /^chown\troot:svc-other .*\/config\.json\.[A-Za-z0-9]{6}$/.test(l))).toHaveLength(1)
      expect(lines).toHaveLength(3)
      expect(lines.some((l) => l.includes('clawd-agent'))).toBe(false)
    })
    it('does not chown anything in test mode (user creation skipped)', () => {
      writeStub(sandbox, 'chown')
      const r = runInstall(sandbox, ['--server', 'wss://x'], { CLAWD_AGENT_TOKEN: 'agent-owned' })
      expect(r.status, r.stderr).toBe(0)
      expect(chownLines()).toEqual([])
    })
    it('writes the files with their final modes while chowning (0600, 0600, 0640)', () => {
      const r = runWithUser([])
      expect(r.status, r.stderr).toBe(0)
      expect(statSync(sandbox.tokenFile).mode & 0o777).toBe(0o600)
      expect(statSync(join(sandbox.configDir, 'gateway-token')).mode & 0o777).toBe(0o600)
      expect(statSync(sandbox.configFile).mode & 0o777).toBe(0o640)
    })
  })

  describe('node detection', () => {
    it('skips NodeSource install when node 18+ is already present', () => {
      runInstall(sandbox, ['--server', 'wss://x', '--token', 't'])
      const log = readStubLog(sandbox)
      expect(log.filter((l) => l.startsWith('curl\t')).length).toBe(0)
      expect(log.filter((l) => l.startsWith('apt-get\t')).length).toBe(0)
    })

    // Linux-only: install.sh:114 gate blocks the full install run this
    // case needs before it ever reaches the node-detection logic.
    it.skipIf(process.platform !== 'linux')('runs NodeSource setup + apt-get install when node is missing', () => {
      // Replace the node stub with a non-existent binary by removing it
      // from PATH for *only* this test. Easiest way: make the stub fail
      // the `command -v node` check by... actually `command -v` will
      // still find the stub. We need to remove the file.
      rmSync(join(sandbox.stubsDir, 'node'))

      const r = runInstall(sandbox, ['--server', 'wss://x', '--token', 't'])
      // The script attempts to install node via apt-get. With our stubs
      // that succeed but never actually install node, the
      // post-install `command -v node` check would fail.
      // We accept either: success (if PATH has real node from /usr/bin)
      // OR failure mentioning the curl + apt-get path was taken.
      const log = readStubLog(sandbox)
      const apt = log.filter((l) => l.startsWith('apt-get\t'))
      const curl = log.filter((l) => l.startsWith('curl\t'))
      expect(apt.length, `apt-get not invoked. log:\n${log.join('\n')}`).toBeGreaterThan(0)
      expect(curl.length, `curl not invoked. log:\n${log.join('\n')}`).toBeGreaterThan(0)
      // The status doesn't matter here — we're asserting on *behavior*
      // (the script took the install path), not on whether the host
      // had a real node binary to validate against.
      void r
    })
  })

  // Every case here runs the installer to completion, which install.sh:114
  // hard-gates on `uname -s = Linux` before doing anything else.
  describe.skipIf(process.platform !== 'linux')('verify step', () => {
    it('fails loud on the wire-level "auth_error" message type', () => {
      writeStub(sandbox, 'journalctl', {
        stdout: 'Apr 26 12:00:00 host clawd[1]: received auth_error from server\n',
      })
      const r = runInstall(sandbox, ['--server', 'wss://x', '--token', 'wrong'])
      expect(r.status).not.toBe(0)
      expect(r.stderr.toLowerCase()).toContain('auth')
    })

    it('fails loud on the human "Authentication failed: ..." log line that the agent actually emits', () => {
      // This is the real wording from src/agent.ts:97 — the previous
      // regex (`auth.failed`) DID NOT match this string, so a
      // bad-token install would have silently passed verify.
      writeStub(sandbox, 'journalctl', {
        stdout: 'Apr 26 12:00:00 host clawd[1]: [clawd-agent][ERROR] Authentication failed: invalid token\n',
      })
      const r = runInstall(sandbox, ['--server', 'wss://x', '--token', 'wrong'])
      expect(r.status).not.toBe(0)
      expect(r.stderr).toContain('auth error detected')
    })

    it('does not false-match unrelated log noise containing "forbidden" or "401"', () => {
      // We deliberately removed those patterns from the regex; lock
      // that decision in with a regression test so a future tightening
      // doesn't accidentally re-introduce them.
      writeStub(sandbox, 'journalctl', {
        stdout: 'Apr 26 12:00:00 host kernel: audit: forbidden syscall (unrelated)\nApr 26 12:00:01 host x: GET /foo 401\n',
      })
      const r = runInstall(sandbox, ['--server', 'wss://x', '--token', 't'])
      expect(r.status, `should not fail on unrelated 'forbidden'/'401' noise. stderr: ${r.stderr}`).toBe(0)
    })

    it('fails when the unit never reaches active', () => {
      writeStub(sandbox, 'systemctl', {
        extraScript: `
case "$1" in
  is-active) exit 3 ;;
esac
exit 0
`,
      })
      const r = runInstall(sandbox, ['--server', 'wss://x', '--token', 't'])
      expect(r.status).not.toBe(0)
      expect(r.stderr).toContain("failed to start")
    })
  })

  // Same install.sh:114 `uname -s = Linux` gate as the other blocks above.
  describe.skipIf(process.platform !== 'linux')('preflight', () => {
    it('refuses when systemd is not detected', () => {
      // Point the systemd-probe path at a directory that doesn't exist.
      const r = runInstall(sandbox, ['--server', 'wss://x', '--token', 't'], {
        CLAWD_INSTALL_SYSTEMD_PROBE: join(sandbox.dir, 'no-such-dir'),
      })
      expect(r.status).not.toBe(0)
      expect(r.stderr.toLowerCase()).toContain('systemd not detected')
    })
  })

  // Temporary files: every file is written next to its final path and moved into
  // place. A step that fails between the `mktemp` and the `mv` must not leave the
  // temporary file behind (the token files hold a secret by then).
  describe.skipIf(process.platform !== 'linux')('temporary files on failure', () => {
    // No root here: chown is a stub (a no-op unless failOn replaces it).
    beforeEach(() => writeStub(sandbox, 'chown'))
    const unitDir = () => join(sandbox.dir, 'etc', 'systemd', 'system')
    const unitLeftovers = () => readdirSync(unitDir()).filter((n) => /^clawd-monitor-agent\.service\.[A-Za-z0-9]{6}$/.test(n))
    const gatewayTokenFile = () => join(sandbox.configDir, 'gateway-token')
    const suppliedGateway = () => {
      const f = join(sandbox.dir, 'supplied-gateway-token')
      writeFileSync(f, 'gw-new\n')
      return f
    }
    const run = (env: Record<string, string> = {}) =>
      runInstall(sandbox, ['--server', 'wss://x', '--gateway-token-file', suppliedGateway()], {
        CLAWD_INSTALL_SKIP_USER_CREATE: '0',
        CLAWD_AGENT_TOKEN: 'agent-new',
        ...env,
      })
    /** Make `cmd` (chown or chmod) fail when its last argument matches the shell pattern. */
    // The stderr 'simulated failure' only shows the stub fired; the installer's
    // own banner is asserted in the mv cases below.
    const failOn = (cmd: 'chown' | 'chmod', pattern: string) =>
      writeStub(sandbox, cmd, {
        extraScript: `
for last in "$@"; do :; done
case "$last" in ${pattern}) echo "${cmd}: simulated failure" >&2; exit 1 ;; esac
${cmd === 'chmod' ? 'exec /bin/chmod "$@"' : ''}
`,
      })
    const seedPrevious = () => {
      mkdirSync(sandbox.configDir, { recursive: true })
      writeFileSync(sandbox.configFile, 'previous-config')
      writeFileSync(sandbox.tokenFile, 'previous-token\n')
      writeFileSync(gatewayTokenFile(), 'previous-gateway\n')
      writeFileSync(sandbox.serviceFile, 'previous-unit')
    }
    const expectNoTemporaryFiles = () => {
      expect(tempLeftovers(sandbox)).toEqual([])
      expect(unitLeftovers()).toEqual([])
    }
    const expectPreviousFiles = (names: Array<'config' | 'token' | 'gateway' | 'unit'>) => {
      const files = {
        config: [sandbox.configFile, 'previous-config'],
        token: [sandbox.tokenFile, 'previous-token\n'],
        gateway: [gatewayTokenFile(), 'previous-gateway\n'],
        unit: [sandbox.serviceFile, 'previous-unit'],
      } as const
      for (const n of names) expect(readFileSync(files[n][0], 'utf-8'), n).toBe(files[n][1])
    }

    it('removes the agent token temporary file when its chown fails, and leaves every previous file alone', () => {
      seedPrevious()
      failOn('chown', '*/token.??????')
      const r = run()
      expect(r.status).not.toBe(0)
      expect(r.stderr).toContain('simulated failure')
      expectNoTemporaryFiles()
      expectPreviousFiles(['config', 'token', 'gateway', 'unit'])
    })
    it('removes the gateway token temporary file when its chown fails, and keeps the previous gateway token file', () => {
      seedPrevious()
      failOn('chown', '*/gateway-token.??????')
      const r = run()
      expect(r.status).not.toBe(0)
      expect(r.stderr).toContain('simulated failure')
      expectNoTemporaryFiles()
      expectPreviousFiles(['config', 'gateway', 'unit'])
      // The token file before it was moved into place: that file is complete and stays.
      expect(readFileSync(sandbox.tokenFile, 'utf-8').trim()).toBe('agent-new')
    })
    it('removes the config temporary file when its chown fails, and keeps the previous config', () => {
      seedPrevious()
      failOn('chown', '*/config.json.??????')
      const r = run()
      expect(r.status).not.toBe(0)
      expect(r.stderr).toContain('simulated failure')
      expectNoTemporaryFiles()
      expectPreviousFiles(['config'])
    })
    it('removes the unit temporary file when its chmod fails, and keeps the previous unit', () => {
      seedPrevious()
      failOn('chmod', '*.service.??????')
      const r = run()
      expect(r.status).not.toBe(0)
      expect(r.stderr).toContain('simulated failure')
      expectNoTemporaryFiles()
      expectPreviousFiles(['config', 'unit'])
    })
    // A failing mv inside a write function returns 1 to the caller, so the ERR
    // trap prints its banner and the EXIT trap removes the temporary file.
    const mvCases: Array<[string, string, Array<'config' | 'token' | 'gateway' | 'unit'>]> = [
      ['token file', '*/token', ['config', 'gateway', 'unit']],
      ['gateway token file', '*/gateway-token', ['config', 'unit']],
      ['unit', '*.service', ['config']],
      ['config', '*/config.json', []],
    ]
    for (const [label, target, untouched] of mvCases) {
      it(`reports the abort and leaves no temporary file when moving the ${label} into place fails`, () => {
        seedPrevious()
        writeStub(sandbox, 'mv', {
          extraScript: `
for last in "$@"; do :; done
case "$last" in ${target}) echo "mv: simulated failure" >&2; exit 1 ;; esac
exec /bin/mv "$@"
`,
        })
        const r = run()
        expect(r.status).not.toBe(0)
        expect(r.stderr).toContain('installer aborted')
        expectNoTemporaryFiles()
        expectPreviousFiles(untouched)
      })
    }
    it('leaves no final file behind when there was none before the run', () => {
      failOn('chown', '*/token.??????')
      const r = run()
      expect(r.status).not.toBe(0)
      expectNoTemporaryFiles()
      expect(existsSync(sandbox.tokenFile)).toBe(false)
      expect(existsSync(gatewayTokenFile())).toBe(false)
      expect(existsSync(sandbox.configFile)).toBe(false)
      expect(existsSync(sandbox.serviceFile)).toBe(false)
    })
    it('leaves no temporary file after a successful run, and keeps the moved token file when a later step fails', () => {
      const ok = run()
      expect(ok.status, ok.stderr).toBe(0)
      expectNoTemporaryFiles()
      expect(readFileSync(sandbox.tokenFile, 'utf-8').trim()).toBe('agent-new')
      // A failing later step (config.json) removes only its own temporary file.
      rmSync(sandbox.configFile)
      failOn('chown', '*/config.json.??????')
      const failed = run({ CLAWD_AGENT_TOKEN: 'agent-newer' })
      expect(failed.status).not.toBe(0)
      expectNoTemporaryFiles()
      expect(readFileSync(sandbox.tokenFile, 'utf-8').trim()).toBe('agent-newer')
      expect(readFileSync(gatewayTokenFile(), 'utf-8').trim()).toBe('gw-new')
    })
  })

  // A failing command inside an installer function or a command substitution
  // ends the run with the abort banner, printed once (the ERR trap is inherited
  // by functions and prints only in the top-level shell).
  describe.skipIf(process.platform !== 'linux')('abort banner', () => {
    const banners = (stderr: string) => stderr.split('installer aborted').length - 1
    const run = (env: Record<string, string> = {}, extraArgs: string[] = []) =>
      runInstall(sandbox, ['--server', 'wss://x', '--gateway-token', 'gw', '--name', 'host', ...extraArgs], {
        CLAWD_INSTALL_SKIP_USER_CREATE: '0',
        CLAWD_AGENT_TOKEN: 'agent-new',
        ...env,
      })
    // chown is a no-op stub (no root here) unless a case makes it fail.
    beforeEach(() => writeStub(sandbox, 'chown'))
    /** Make `cmd` fail when its last argument matches the shell pattern. */
    const failOn = (cmd: 'chown' | 'chmod', pattern: string) =>
      writeStub(sandbox, cmd, {
        extraScript: `
for last in "$@"; do :; done
case "$last" in ${pattern}) exit 1 ;; esac
${cmd === 'chmod' ? 'exec /bin/chmod "$@"' : ''}
`,
      })

    const cases: Array<[string, 'chown' | 'chmod', string]> = [
      ['write_config', 'chown', '*/config.json.??????'],
      ['write_config', 'chmod', '*/config.json.??????'],
      ['write_token_file', 'chown', '*/token.??????'],
      ['write_token_file', 'chmod', '*/token.??????'],
      ['write_gateway_token_file', 'chown', '*/gateway-token.??????'],
      ['write_gateway_token_file', 'chmod', '*/gateway-token.??????'],
      ['write_unit', 'chmod', '*.service.??????'],
    ]
    for (const [fn, cmd, pattern] of cases) {
      it(`prints the abort banner exactly once when ${cmd} fails inside ${fn}`, () => {
        failOn(cmd, pattern)
        const r = run()
        expect(r.status).toBe(1)
        expect(banners(r.stderr), r.stderr).toBe(1)
        expect(r.stderr).toContain(`${cmd} `)
        expect(tempLeftovers(sandbox)).toEqual([])
        expect(readdirSync(join(sandbox.dir, 'etc', 'systemd', 'system')).filter((n) => n !== 'clawd-monitor-agent.service')).toEqual([])
      })
    }

    it('prints the abort banner exactly once when a command inside a command substitution fails', () => {
      writeStub(sandbox, 'hostname', { exitCode: 1 })
      const r = runInstall(sandbox, ['--server', 'wss://x'], { CLAWD_AGENT_TOKEN: 'agent-new' })
      expect(r.status).toBe(1)
      expect(banners(r.stderr), r.stderr).toBe(1)
      expect(r.stderr).toContain('hostname')
      expect(tempLeftovers(sandbox)).toEqual([])
    })

    it('prints the abort banner exactly once when the function returns 1 after a failing mv', () => {
      writeStub(sandbox, 'mv', {
        extraScript: `
for last in "$@"; do :; done
case "$last" in */token) exit 1 ;; esac
exec /bin/mv "$@"
`,
      })
      const r = run()
      expect(r.status).toBe(1)
      expect(banners(r.stderr), r.stderr).toBe(1)
      expect(tempLeftovers(sandbox)).toEqual([])
    })

    it('prints no banner for a usage error (fail inside a function)', () => {
      const r = runInstall(sandbox, ['--server', 'wss://x', '--token', 't', '--name'])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('--name needs a value')
      expect(banners(r.stderr)).toBe(0)
    })

    it('prints no banner on a full successful run', () => {
      const r = run()
      expect(r.status, r.stderr).toBe(0)
      expect(banners(r.stderr)).toBe(0)
    })
  })
})
