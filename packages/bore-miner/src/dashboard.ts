/**
 * Modern Mining Dashboard
 *
 * A clean, persistent dashboard that updates in place.
 * No log spew - everything updates visually.
 */

import chalk from 'chalk';
import logUpdate from 'log-update';
import { ethers } from 'ethers';

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export type MiningPhase =
  | 'initializing'
  | 'waiting_commit'
  | 'grinding'
  | 'submitting_commit'
  | 'waiting_reveal'
  | 'submitting_reveal'
  | 'success'
  | 'waiting_funds'
  | 'error';

export interface DashboardState {
  // Wallet info
  ownerAddress: string;
  smartWalletAddress?: string;
  ethBalance: bigint;
  boreBalance: bigint;
  sessionBoreMined: bigint;

  // Mode
  mode: 'gasless' | 'self-pay';
  network: 'mainnet' | 'sepolia';
  paymasterHealthy?: boolean;
  selfPayRunway?: number;

  // Current epoch
  epoch: bigint;
  phase: MiningPhase;

  // Timers
  commitSecondsRemaining?: number;
  revealSecondsRemaining?: number;
  revealOpensIn?: number; // Time until reveal window opens (0 once open)

  // Grinding stats
  hashesChecked: number;
  hashRate: number;
  maxAttempts: number;

  // Session stats
  epochsAttempted: number;
  epochsMined: number;

  // Steps completed this epoch
  commitDone: boolean;
  revealDone: boolean;

  // Error/warning
  error?: string;
  warning?: string;
}

export class MiningDashboard {
  private state: DashboardState;
  private spinnerFrame: number = 0;
  private intervalId: NodeJS.Timeout | null = null;
  private enabled: boolean;
  private lastRender: string = '';
  private lastRenderTime: number = 0;
  private renderErrors: number = 0;
  private fallbackMode: boolean = false;
  private rendering: boolean = false; // Prevent re-entrant renders

  // Timer sync: store when timers were last updated from RPC
  private timerSyncTime: number = 0;
  private syncedCommitRemaining: number = 0;
  private syncedRevealOpensIn: number = 0;

  constructor(enabled: boolean = true) {
    // Only enable fancy dashboard if TTY and not in CI/minimal environments
    const isTTY = process.stdout.isTTY === true;
    const isCI = process.env.CI === 'true' || process.env.TERM === 'dumb';
    this.enabled = enabled && isTTY && !isCI;
    this.state = this.getDefaultState();
  }

  private getDefaultState(): DashboardState {
    return {
      ownerAddress: '',
      ethBalance: 0n,
      boreBalance: 0n,
      sessionBoreMined: 0n,
      mode: 'gasless',
      network: 'sepolia',
      epoch: 0n,
      phase: 'initializing',
      hashesChecked: 0,
      hashRate: 0,
      maxAttempts: 10_000_000,
      epochsAttempted: 0,
      epochsMined: 0,
      commitDone: false,
      revealDone: false,
    };
  }

  start(): void {
    if (!this.enabled) return;

    // Start spinner animation - 200ms is plenty smooth and less CPU intensive
    this.intervalId = setInterval(() => {
      this.spinnerFrame = (this.spinnerFrame + 1) % SPINNER_FRAMES.length;
      this.render();
    }, 200);
  }

  stop(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    if (this.enabled && !this.fallbackMode) {
      try {
        logUpdate.done();
      } catch {
        // Ignore errors during cleanup
      }
    }
  }

  update(partial: Partial<DashboardState>): void {
    // Sync timer values when they're updated from RPC
    if (partial.commitSecondsRemaining !== undefined) {
      this.syncedCommitRemaining = partial.commitSecondsRemaining;
      this.timerSyncTime = Date.now();
    }
    if (partial.revealOpensIn !== undefined) {
      this.syncedRevealOpensIn = partial.revealOpensIn;
      this.timerSyncTime = Date.now();
    }

    this.state = { ...this.state, ...partial };
    this.render();
  }

  // Get interpolated timer values (countdown locally between RPC updates)
  private getInterpolatedTimers(): { commitRemaining: number; revealOpensIn: number } {
    const elapsed = Math.floor((Date.now() - this.timerSyncTime) / 1000);
    return {
      commitRemaining: Math.max(0, this.syncedCommitRemaining - elapsed),
      revealOpensIn: Math.max(0, this.syncedRevealOpensIn - elapsed),
    };
  }

  private render(): void {
    if (!this.enabled) return;

    // If we've had too many errors, switch to fallback mode (simple logging)
    if (this.fallbackMode) {
      this.renderFallback();
      return;
    }

    // Throttle renders to max 5/second to avoid overwhelming the terminal
    const now = Date.now();
    if (now - this.lastRenderTime < 200) return;
    this.lastRenderTime = now;

    try {
      const output = this.buildDisplay();
      if (output !== this.lastRender) {
        logUpdate(output);
        this.lastRender = output;
      }
      this.renderErrors = 0; // Reset error count on success
    } catch (err) {
      this.renderErrors++;
      if (this.renderErrors >= 3) {
        // Too many errors, switch to fallback mode
        this.fallbackMode = true;
        console.error('[Dashboard] Switching to fallback mode due to render errors');
        try {
          logUpdate.done();
        } catch {
          // Ignore
        }
      }
    }
  }

  private renderFallback(): void {
    // Simple fallback: just log phase changes
    const s = this.state;
    const now = Date.now();
    if (now - this.lastRenderTime < 5000) return; // Log at most every 5s
    this.lastRenderTime = now;

    const phase = s.phase;
    const epoch = s.epoch.toString();
    let msg = `[Epoch ${epoch}] ${phase}`;

    if (phase === 'grinding') {
      const pct = ((s.hashesChecked / s.maxAttempts) * 100).toFixed(1);
      msg += ` - ${pct}% (${s.hashRate}/s)`;
    } else if (phase === 'waiting_reveal' && s.revealOpensIn) {
      msg += ` - opens in ${s.revealOpensIn}s`;
    }

    console.log(msg);
  }

  private buildDisplay(): string {
    const s = this.state;
    const lines: string[] = [];
    const width = 62;

    // Top border
    lines.push(chalk.cyan('┌' + '─'.repeat(width) + '┐'));

    // Header
    lines.push(chalk.cyan('│') + chalk.bold.cyan('  BORE Miner ') + chalk.gray('v0.2.0') + ' '.repeat(width - 17) + chalk.cyan('│'));
    lines.push(chalk.cyan('├' + '─'.repeat(width) + '┤'));

    // Wallet section
    const ownerShort = s.ownerAddress ? `${s.ownerAddress.slice(0, 6)}...${s.ownerAddress.slice(-4)}` : '---';
    const smartShort = s.smartWalletAddress ? `${s.smartWalletAddress.slice(0, 6)}...${s.smartWalletAddress.slice(-4)}` : '';
    const walletLine = smartShort
      ? `  Wallet   ${ownerShort}  ${chalk.gray('Smart:')} ${smartShort}`
      : `  Wallet   ${ownerShort}`;
    lines.push(chalk.cyan('│') + walletLine.padEnd(width) + chalk.cyan('│'));

    // Balance line
    const ethBal = ethers.formatEther(s.ethBalance);
    const sessionBore = ethers.formatEther(s.sessionBoreMined);
    const balanceLine = `  Balance  ${chalk.yellow(ethBal.slice(0, 8))} ETH  ${chalk.gray('│')}  ${chalk.green(sessionBore.slice(0, 8))} BORE mined`;
    lines.push(chalk.cyan('│') + this.padWithColor(balanceLine, width) + chalk.cyan('│'));

    // Mode line
    const modeColor = s.mode === 'gasless' ? chalk.green : chalk.yellow;
    const modeText = s.mode.toUpperCase();
    const networkText = s.network.charAt(0).toUpperCase() + s.network.slice(1);

    let modeExtra = '';
    if (s.mode === 'gasless' && s.paymasterHealthy === false) {
      modeExtra = chalk.red(' (paymaster down)');
    } else if (s.mode === 'self-pay' && s.selfPayRunway !== undefined) {
      const runwayColor = s.selfPayRunway < 10 ? chalk.red : s.selfPayRunway < 50 ? chalk.yellow : chalk.green;
      modeExtra = ` ${runwayColor(`(~${s.selfPayRunway} mines)`)}`;
    }

    const modeLine = `  Mode     ${modeColor(modeText)}${modeExtra}  ${chalk.gray('│')}  Network: ${networkText}`;
    lines.push(chalk.cyan('│') + this.padWithColor(modeLine, width) + chalk.cyan('│'));

    // Separator
    lines.push(chalk.cyan('├' + '─'.repeat(width) + '┤'));

    // Epoch timeline
    const epochLine = this.buildEpochLine();
    lines.push(chalk.cyan('│') + this.padWithColor(epochLine, width) + chalk.cyan('│'));

    // Separator
    lines.push(chalk.cyan('├' + '─'.repeat(width) + '┤'));

    // Activity line
    const activityLine = this.buildActivityLine();
    lines.push(chalk.cyan('│') + this.padWithColor(activityLine, width) + chalk.cyan('│'));

    // Session stats line
    const sessionLine = `  Session  ${s.epochsMined}/${s.epochsAttempted} epochs mined`;
    lines.push(chalk.cyan('│') + sessionLine.padEnd(width) + chalk.cyan('│'));

    // Error/warning if present (wrap long messages)
    if (s.error) {
      lines.push(chalk.cyan('├' + '─'.repeat(width) + '┤'));
      const maxLineLen = width - 4;
      const errorLines = this.wrapText(s.error, maxLineLen);
      errorLines.forEach((line, i) => {
        const prefix = i === 0 ? `${chalk.red('✗')} ` : '  ';
        lines.push(chalk.cyan('│') + `  ${prefix}${line}`.padEnd(width) + chalk.cyan('│'));
      });
    } else if (s.warning) {
      lines.push(chalk.cyan('├' + '─'.repeat(width) + '┤'));
      const maxLineLen = width - 4;
      const warnLines = this.wrapText(s.warning, maxLineLen);
      warnLines.forEach((line, i) => {
        const prefix = i === 0 ? `${chalk.yellow('!')} ` : '  ';
        lines.push(chalk.cyan('│') + `  ${prefix}${line}`.padEnd(width) + chalk.cyan('│'));
      });
    }

    // Bottom border
    lines.push(chalk.cyan('└' + '─'.repeat(width) + '┘'));

    return lines.join('\n');
  }

  private buildEpochLine(): string {
    const s = this.state;
    const epoch = `  Epoch ${s.epoch.toString().padStart(4)}  `;

    // Get interpolated timers (countdown locally between RPC updates)
    const timers = this.getInterpolatedTimers();

    // Commit status
    let commitStatus: string;
    if (s.commitDone) {
      commitStatus = chalk.green('✓') + ' COMMIT';
    } else if (s.phase === 'grinding' || s.phase === 'submitting_commit' || s.phase === 'waiting_commit') {
      const remaining = timers.commitRemaining;
      const progress = this.buildProgressBar(60 - remaining, 60, 8);
      commitStatus = chalk.cyan('●') + ` COMMIT ${progress} ${remaining}s`;
    } else {
      commitStatus = chalk.gray('○') + ' COMMIT';
    }

    // Reveal status
    let revealStatus: string;
    if (s.revealDone) {
      revealStatus = chalk.green('✓') + ' REVEAL';
    } else if (s.phase === 'submitting_reveal') {
      revealStatus = chalk.cyan('●') + ' REVEAL submitting...';
    } else if (s.phase === 'waiting_reveal') {
      const opensIn = timers.revealOpensIn;
      if (opensIn > 0) {
        // Waiting for reveal window to open
        const progress = this.buildProgressBar(60 - opensIn, 60, 8);
        revealStatus = chalk.yellow('◐') + ` REVEAL ${progress} opens ${opensIn}s`;
      } else {
        // Window is open, should be submitting soon
        revealStatus = chalk.cyan('●') + ' REVEAL ready';
      }
    } else if (s.commitDone) {
      revealStatus = chalk.gray('○') + ' REVEAL';
    } else {
      revealStatus = chalk.gray('○') + ' REVEAL';
    }

    return `${epoch}${commitStatus}  ${chalk.gray('│')}  ${revealStatus}`;
  }

  private buildActivityLine(): string {
    const s = this.state;
    const spinner = chalk.cyan(SPINNER_FRAMES[this.spinnerFrame]);

    switch (s.phase) {
      case 'initializing':
        return `  ${spinner} Initializing...`;

      case 'waiting_commit':
        return `  ${spinner} Waiting for commit window...`;

      case 'grinding': {
        const pct = ((s.hashesChecked / s.maxAttempts) * 100).toFixed(1);
        const rate = this.formatRate(s.hashRate);
        const progress = this.buildProgressBar(s.hashesChecked, s.maxAttempts, 15);
        return `  ${spinner} Grinding ${progress} ${pct}% @ ${rate}`;
      }

      case 'submitting_commit':
        return `  ${spinner} Submitting commitment...`;

      case 'waiting_reveal':
        return `  ${spinner} Waiting for reveal window...`;

      case 'submitting_reveal':
        return `  ${spinner} Submitting reveal...`;

      case 'success':
        return `  ${chalk.green('✓')} Epoch mined successfully!`;

      case 'waiting_funds':
        const needed = s.mode === 'self-pay' ? 'ETH for gas' : 'paymaster';
        return `  ${spinner} Waiting for ${needed}...`;

      case 'error':
        return `  ${chalk.red('✗')} Mining failed`;

      default:
        return `  ${spinner} ...`;
    }
  }

  private buildProgressBar(current: number, max: number, width: number): string {
    const pct = Math.max(0, Math.min(current / max, 1));
    const filled = Math.min(Math.round(pct * width), width);
    const empty = Math.max(0, width - filled);
    return chalk.cyan('█'.repeat(filled)) + chalk.gray('░'.repeat(empty));
  }

  private formatRate(rate: number): string {
    if (rate >= 1_000_000) return `${(rate / 1_000_000).toFixed(1)}M/s`;
    if (rate >= 1_000) return `${(rate / 1_000).toFixed(0)}K/s`;
    return `${rate}/s`;
  }

  // Strip ANSI and calculate visible length
  private stripAnsi(str: string): string {
    return str.replace(/\x1B\[[0-9;]*[mGKHF]/g, '');
  }

  private padWithColor(str: string, width: number): string {
    const visibleLength = this.stripAnsi(str).length;
    const padding = Math.max(0, width - visibleLength);
    return str + ' '.repeat(padding);
  }

  private wrapText(text: string, maxLen: number): string[] {
    const lines: string[] = [];
    let remaining = text;
    while (remaining.length > 0) {
      if (remaining.length <= maxLen) {
        lines.push(remaining);
        break;
      }
      // Find a good break point
      let breakAt = maxLen;
      const spaceIdx = remaining.lastIndexOf(' ', maxLen);
      if (spaceIdx > maxLen * 0.5) {
        breakAt = spaceIdx;
      }
      lines.push(remaining.slice(0, breakAt));
      remaining = remaining.slice(breakAt).trimStart();
    }
    return lines.length > 0 ? lines : [''];
  }

  // Print a message below the dashboard (for logs when --log-everything)
  log(message: string): void {
    if (!this.enabled || this.fallbackMode) {
      console.log(message);
      return;
    }

    try {
      logUpdate.done();
      console.log(message);
      this.lastRender = ''; // Force re-render
      this.render();
    } catch {
      // Fallback to simple console on error
      console.log(message);
    }
  }
}

// Export singleton for easy use
let dashboardInstance: MiningDashboard | null = null;

export function getDashboard(enabled: boolean = true): MiningDashboard {
  if (!dashboardInstance) {
    dashboardInstance = new MiningDashboard(enabled);
  }
  return dashboardInstance;
}
