import path from 'node:path';

export const DEFAULT_CONFIG = {
  dryRun: true,
  maxPerRun: 5,
  maxNoteLength: 300,
  minDelayMs: 45_000,
  maxDelayMs: 120_000,
  navigationTimeoutMs: 30_000,
  actionTimeoutMs: 10_000,
  headless: false,
  browser: process.env.BROWSER || 'auto',
  browserChannel: 'chrome',
  braveExecutablePath: 'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
  browserExecutablePath: null,
  profileDir: null,
  runsDir: path.resolve('runs'),
  defaultInputPath: path.resolve('data/sample.template.json'),
};

export const STATUS = {
  NOT_CONNECTED: 'Not Connected',
  PENDING: 'Pending',
  ACCEPTED: 'Accepted',
  SKIPPED: 'Skipped',
  DRY_RUN_READY: 'Dry Run - Ready',
  ERROR: 'Error',
};
