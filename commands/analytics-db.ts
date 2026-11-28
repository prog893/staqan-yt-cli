import chalk from 'chalk';
import { initCommand, withSpinner, writeStdout, debug } from '../lib/utils';
import { requireChannel } from '../lib/config';
import { formatJson } from '../lib/formatters';
import {
  rebuildAnalyticsDb,
  getAnalyticsDbStats,
  deleteAnalyticsDb,
} from '../lib/analytics-db';

interface AnalyticsDbOptions {
  channel?: string;
  rebuild?: boolean;
  delete?: boolean;
  verbose?: boolean;
}

/**
 * Manage the derived analytical database for the local report archive.
 *
 * The CSVs are the source of truth; this DB is a disposable projection that
 * can always be rebuilt offline. No agent-facing query interface lives here.
 */
async function analyticsDbCommand(options: AnalyticsDbOptions): Promise<void> {
  initCommand(options);

  const channelId = await requireChannel(options.channel);

  if (options.delete) {
    await withSpinner('Deleting derived analytics database...', 'Failed to delete analytics DB', async (spinner) => {
      const deleted = await deleteAnalyticsDb(channelId);
      spinner.succeed(deleted ? 'Derived analytics database deleted (CSV archive untouched)' : 'No derived analytics database to delete');
    });
    return;
  }

  if (options.rebuild) {
    await withSpinner('Rebuilding derived analytics database from CSVs...', 'Failed to rebuild analytics DB', async (spinner) => {
      const stats = await rebuildAnalyticsDb(channelId);
      spinner.succeed(`Built ${stats.reports} reports / ${stats.rows} rows (${(stats.bytes / 1048576).toFixed(1)} MB)`);
      await writeStdout(formatJson(stats) + '\n');
    });
    return;
  }

  // Default: report status. Offer the rebuild command when not built yet.
  const stats = await getAnalyticsDbStats(channelId);
  if (!stats) {
    debug('analytics-db: no DB found');
    console.log(chalk.yellow('No derived analytics database yet.'));
    console.log(chalk.gray('Build it with:') + ' ' + chalk.cyan('staqan-yt analytics-db --rebuild'));
    return;
  }
  await writeStdout(formatJson(stats) + '\n');
}

export = analyticsDbCommand;
