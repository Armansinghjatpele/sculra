// ==============================================================================
// Sculra Bounded Test Command Runner (worker/src/fix-agent/test-runner.ts)
// ==============================================================================

import { exec } from 'child_process';
import { TestCommandResult } from './types';
import { redactSecrets } from './redaction';
import { FIX_AGENT_POLICY } from './policy';

export type TestExecutionHandler = (
  command: string,
  cwd: string,
  timeoutMs: number
) => Promise<TestCommandResult>;

const ALLOWED_INHERITED_ENV_KEYS = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'TMP',
  'TEMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
  'SystemRoot',
  'SYSTEMROOT',
  'ComSpec',
  'COMSPEC',
  'PATHEXT',
  'WINDIR',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramFiles',
  'PROGRAMFILES',
] as const;

const ALLOWED_COMMAND_BINARIES = new Set([
  'npm',
  'pnpm',
  'yarn',
  'npx',
  'vitest',
  'jest',
  'pytest',
  'node',
  'tsc',
  'eslint',
  'cargo',
  'go',
]);

/**
 * Constructs a minimal allowlisted environment map for untrusted Fix Agent test commands,
 * stripping all application credentials, API keys, and database secrets from child processes.
 */
export function buildSafeTestRunnerEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const safeEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    CI: 'true',
  };

  for (const key of ALLOWED_INHERITED_ENV_KEYS) {
    const val = sourceEnv[key];
    if (typeof val === 'string' && val.length > 0) {
      safeEnv[key] = val;
    }
  }

  return safeEnv;
}

/**
 * Validates that a test command invokes an allowlisted test/build runner binary without
 * shell chaining (`&&`, `||`, `;`, `|`), command substitution, or I/O redirection.
 */
export function validateTestRunnerCommand(command: string): { valid: boolean; reason?: string } {
  if (!command || typeof command !== 'string' || !command.trim()) {
    return { valid: false, reason: 'Test command must be a non-empty string.' };
  }

  const trimmed = command.trim();
  if (/[\r\n]/.test(trimmed)) {
    return { valid: false, reason: 'Multiline shell commands are prohibited in Fix Agent test runner.' };
  }

  // Reject unquoted shell control operators / substitution / redirections
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    const next = trimmed[i + 1] || '';
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle) continue;

    if (ch === '`' || (ch === '$' && next === '(')) {
      return { valid: false, reason: 'Command substitution is prohibited in Fix Agent test runner.' };
    }
    if (!inDouble && (ch === ';' || ch === '|' || ch === '&' || ch === '>' || ch === '<')) {
      return { valid: false, reason: `Unsafe shell operator "${ch}" is prohibited in Fix Agent test runner.` };
    }
  }

  const firstToken = trimmed.split(/\s+/)[0].replace(/^["']|["']$/g, '').toLowerCase();
  const baseBinary = firstToken.split(/[\\/]/).pop()?.replace(/\.(cmd|exe|bat)$/i, '') || '';
  if (!ALLOWED_COMMAND_BINARIES.has(baseBinary)) {
    return {
      valid: false,
      reason: `Executable "${baseBinary}" is not on the Fix Agent test runner allowlist.`,
    };
  }

  return { valid: true };
}

export class TestRunner {
  private customHandler?: TestExecutionHandler;

  constructor(customHandler?: TestExecutionHandler) {
    this.customHandler = customHandler;
  }

  /**
   * Executes an allowlisted test command inside the isolated workspace with minimal sanitized env,
   * strict timeout, and bounded redacted output capture.
   */
  async runCommand(command: string, cwd: string, timeoutSeconds = 120): Promise<TestCommandResult> {
    const timeoutMs = timeoutSeconds * 1000;

    if (this.customHandler) {
      return this.customHandler(command, cwd, timeoutMs);
    }

    const validation = validateTestRunnerCommand(command);
    if (!validation.valid) {
      return {
        command,
        exitCode: 126,
        durationMs: 0,
        passed: false,
        stdoutSnippet: '',
        stderrSnippet: validation.reason || 'Disallowed command',
        timedOut: false,
      };
    }

    const startTime = Date.now();
    const safeEnv = buildSafeTestRunnerEnv(process.env);

    return new Promise((resolve) => {
      let timedOut = false;
      exec(
        command,
        {
          cwd,
          timeout: timeoutMs,
          maxBuffer: FIX_AGENT_POLICY.MAX_TEST_OUTPUT_BYTES * 2,
          env: safeEnv,
        },
        (error, stdout, stderr) => {
          const durationMs = Date.now() - startTime;
          const exitCode = error ? (error as any).code || 1 : 0;
          timedOut = error?.killed || false;

          let cleanStdout = redactSecrets(stdout || '');
          let cleanStderr = redactSecrets(stderr || '');

          if (cleanStdout.length > FIX_AGENT_POLICY.MAX_TEST_OUTPUT_BYTES) {
            cleanStdout = cleanStdout.slice(0, FIX_AGENT_POLICY.MAX_TEST_OUTPUT_BYTES) + '\n...[TRUNCATED]';
          }

          if (cleanStderr.length > FIX_AGENT_POLICY.MAX_TEST_OUTPUT_BYTES) {
            cleanStderr = cleanStderr.slice(0, FIX_AGENT_POLICY.MAX_TEST_OUTPUT_BYTES) + '\n...[TRUNCATED]';
          }

          resolve({
            command,
            exitCode: timedOut ? 124 : exitCode,
            durationMs,
            passed: exitCode === 0 && !timedOut,
            stdoutSnippet: cleanStdout,
            stderrSnippet: cleanStderr,
            timedOut,
          });
        }
      );
    });
  }
}
