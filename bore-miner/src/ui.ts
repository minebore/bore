/**
 * Modern Terminal UI Components for BORE Miner CLI
 *
 * Provides slick, agentic-first display with spinners, progress bars,
 * and live-updating dashboard views.
 */

import chalk from 'chalk';
import logUpdate from 'log-update';
import figures from 'figures';

export interface MiningDisplayState {
  route: 'gasless' | 'self-pay' | null;
  phase: 'init' | 'waiting' | 'commit' | 'grinding' | 'reveal' | 'success' | 'error';
  epoch: bigint;
  hashesChecked: number;
  hashRate: number;
  prefilterPasses: number;
  al8Computations: number;
  maxAttempts: number;
  sessionMined: number;
  sessionAttempted: number;
  totalRewards: string;
  paymasterStatus?: string;
  paymasterRemaining?: string;
  selfPayRunway?: number;
  commitRemaining?: number;
  revealRemaining?: number;
  message?: string;
  error?: string;
}

const LOGO = `
${chalk.cyan('  ____   ___  ____  _____')}
${chalk.cyan(' | __ ) / _ \\|  _ \\| ____|')}
${chalk.cyan(' |  _ \\| | | | |_) |  _|')}
${chalk.cyan(' | |_) | |_| |  _ <| |___')}
${chalk.cyan(' |____/ \\___/|_| \\_\\_____|')}
`;

const LOGO_SMALL = chalk.cyan.bold('BORE');

export function printLogo(): void {
  console.log(LOGO);
}

export function printHeader(version: string): void {
  console.log(chalk.gray('─'.repeat(50)));
  console.log(`${LOGO_SMALL} ${chalk.gray('Mining CLI')} ${chalk.gray('v' + version)}`);
  console.log(chalk.gray('─'.repeat(50)));
}

function routeIcon(route: 'gasless' | 'self-pay' | null): string {
  if (route === 'gasless') return chalk.green(figures.tick);
  if (route === 'self-pay') return chalk.yellow(figures.warning);
  return chalk.gray(figures.bullet);
}

function routeLabel(route: 'gasless' | 'self-pay' | null): string {
  if (route === 'gasless') return chalk.green('GASLESS');
  if (route === 'self-pay') return chalk.yellow('SELF-PAY');
  return chalk.gray('AUTO');
}

function phaseIcon(phase: MiningDisplayState['phase']): string {
  switch (phase) {
    case 'init': return chalk.blue(figures.info);
    case 'waiting': return chalk.gray(figures.ellipsis);
    case 'commit': return chalk.cyan(figures.arrowRight);
    case 'grinding': return chalk.magenta(figures.star);
    case 'reveal': return chalk.cyan(figures.arrowRight);
    case 'success': return chalk.green(figures.tick);
    case 'error': return chalk.red(figures.cross);
    default: return figures.bullet;
  }
}

function phaseLabel(phase: MiningDisplayState['phase']): string {
  switch (phase) {
    case 'init': return chalk.blue('INITIALIZING');
    case 'waiting': return chalk.gray('WAITING');
    case 'commit': return chalk.cyan('COMMIT PHASE');
    case 'grinding': return chalk.magenta('GRINDING');
    case 'reveal': return chalk.cyan('REVEAL PHASE');
    case 'success': return chalk.green('SUCCESS');
    case 'error': return chalk.red('ERROR');
    default: return chalk.gray('UNKNOWN');
  }
}

function progressBar(current: number, max: number, width: number = 20): string {
  const percentage = Math.min(current / max, 1);
  const filled = Math.round(percentage * width);
  const empty = width - filled;
  const bar = chalk.cyan('█'.repeat(filled)) + chalk.gray('░'.repeat(empty));
  const pct = (percentage * 100).toFixed(1).padStart(5);
  return `${bar} ${chalk.white(pct)}%`;
}

function formatHashRate(rate: number): string {
  if (rate >= 1_000_000) return `${(rate / 1_000_000).toFixed(2)}M/s`;
  if (rate >= 1_000) return `${(rate / 1_000).toFixed(1)}K/s`;
  return `${rate}/s`;
}

function formatTime(seconds: number): string {
  if (seconds <= 0) return '0s';
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}m ${secs}s`;
}

export function renderDashboard(state: MiningDisplayState): string {
  const lines: string[] = [];

  // Header line with route and phase
  const header = `${routeIcon(state.route)} ${routeLabel(state.route)} ${chalk.gray('│')} ${phaseIcon(state.phase)} ${phaseLabel(state.phase)}`;
  lines.push(header);
  lines.push(chalk.gray('─'.repeat(50)));

  // Epoch info
  lines.push(`${chalk.gray('Epoch:')} ${chalk.white.bold(state.epoch.toString())}`);

  // Phase-specific content
  if (state.phase === 'grinding') {
    lines.push('');
    lines.push(`${chalk.gray('Progress:')} ${progressBar(state.hashesChecked, state.maxAttempts, 25)}`);
    lines.push(`${chalk.gray('Hashes:')}  ${chalk.white(state.hashesChecked.toLocaleString())} ${chalk.gray('/')} ${state.maxAttempts.toLocaleString()}`);
    lines.push(`${chalk.gray('Rate:')}    ${chalk.cyan(formatHashRate(state.hashRate))}`);
    lines.push(`${chalk.gray('AL8:')}     ${chalk.yellow(state.al8Computations.toLocaleString())} ${chalk.gray(`(prefilter: ${state.prefilterPasses})`)}`);
  }

  if (state.phase === 'waiting' || state.phase === 'commit') {
    if (state.commitRemaining !== undefined && state.commitRemaining > 0) {
      lines.push(`${chalk.gray('Commit closes:')} ${chalk.yellow(formatTime(state.commitRemaining))}`);
    }
  }

  if (state.phase === 'reveal') {
    if (state.revealRemaining !== undefined && state.revealRemaining > 0) {
      lines.push(`${chalk.gray('Reveal closes:')} ${chalk.yellow(formatTime(state.revealRemaining))}`);
    }
  }

  // Session stats
  lines.push('');
  lines.push(chalk.gray('─'.repeat(50)));
  const sessionStr = `${state.sessionMined}/${state.sessionAttempted}`;
  lines.push(`${chalk.gray('Session:')} ${chalk.white(sessionStr)} epochs ${chalk.gray('│')} ${chalk.cyan(state.totalRewards)} BORE`);

  // Route-specific info
  if (state.route === 'gasless' && state.paymasterStatus) {
    const pmStatus = state.paymasterRemaining
      ? `${state.paymasterStatus} (${state.paymasterRemaining})`
      : state.paymasterStatus;
    lines.push(`${chalk.gray('Paymaster:')} ${pmStatus === 'ok' ? chalk.green(pmStatus) : chalk.yellow(pmStatus)}`);
  }

  if (state.route === 'self-pay' && state.selfPayRunway !== undefined) {
    const runwayColor = state.selfPayRunway < 10 ? chalk.red : state.selfPayRunway < 50 ? chalk.yellow : chalk.green;
    lines.push(`${chalk.gray('Runway:')} ${runwayColor(`~${state.selfPayRunway} mines`)}`);
  }

  // Message or error
  if (state.message) {
    lines.push('');
    lines.push(chalk.gray(state.message));
  }

  if (state.error) {
    lines.push('');
    lines.push(chalk.red(`Error: ${state.error}`));
  }

  return lines.join('\n');
}

export class LiveDisplay {
  private enabled: boolean;
  private lastUpdate: number = 0;
  private minInterval: number = 100; // ms

  constructor(enabled: boolean = true) {
    this.enabled = enabled && process.stdout.isTTY === true;
  }

  update(state: MiningDisplayState): void {
    if (!this.enabled) return;

    const now = Date.now();
    if (now - this.lastUpdate < this.minInterval) return;
    this.lastUpdate = now;

    logUpdate(renderDashboard(state));
  }

  clear(): void {
    if (!this.enabled) return;
    logUpdate.clear();
  }

  done(): void {
    if (!this.enabled) return;
    logUpdate.done();
  }

  persist(message: string): void {
    if (!this.enabled) {
      console.log(message);
      return;
    }
    logUpdate.done();
    console.log(message);
  }
}

// Formatting helpers for structured output
export function formatKeyValue(key: string, value: string, keyWidth: number = 20): string {
  return `${chalk.gray(key.padEnd(keyWidth))} ${chalk.white(value)}`;
}

export function formatSection(title: string): string {
  return `\n${chalk.cyan.bold(title)}\n${chalk.gray('─'.repeat(title.length))}`;
}

export function formatSuccess(message: string): string {
  return `${chalk.green(figures.tick)} ${message}`;
}

export function formatError(message: string): string {
  return `${chalk.red(figures.cross)} ${message}`;
}

export function formatWarning(message: string): string {
  return `${chalk.yellow(figures.warning)} ${message}`;
}

export function formatInfo(message: string): string {
  return `${chalk.blue(figures.info)} ${message}`;
}

// Box-style output for important info
export function formatBox(title: string, content: string[], borderColor: 'cyan' | 'green' | 'yellow' | 'red' = 'cyan'): string {
  const color = chalk[borderColor];
  const maxWidth = Math.max(title.length, ...content.map(l => stripAnsi(l).length));
  const width = maxWidth + 4;

  const lines: string[] = [];
  lines.push(color('┌' + '─'.repeat(width) + '┐'));
  lines.push(color('│') + ` ${chalk.bold(title)}`.padEnd(width + (title.length - stripAnsi(title).length) + 1) + color('│'));
  lines.push(color('├' + '─'.repeat(width) + '┤'));

  for (const line of content) {
    const padding = width - stripAnsi(line).length;
    lines.push(color('│') + ` ${line}` + ' '.repeat(padding - 1) + color('│'));
  }

  lines.push(color('└' + '─'.repeat(width) + '┘'));

  return lines.join('\n');
}

function stripAnsi(str: string): string {
  // eslint-disable-next-line no-control-regex
  return str.replace(/\x1B\[[0-9;]*[mGKHF]/g, '');
}

// Spinner frames for custom animations
export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
export const MINING_FRAMES = ['⛏ ', ' ⛏', '  ⛏', '   ⛏', '  ⛏', ' ⛏'];
