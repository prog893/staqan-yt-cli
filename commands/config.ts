import chalk from 'chalk';
import * as fs from 'fs/promises';
import * as path from 'path';
import { getConfig, getConfigValue, setConfigValue, getOutputFormat, requireChannel, DEFAULT_LOCK_TIMEOUT_MS } from '../lib/config';
import { success, info, warning, CACHE_DIR, writeStdout, unlinkIfPresent } from '../lib/utils';
import { formatData, formatJson } from '../lib/formatters';
import { getChannelId } from '../lib/youtube';
import { getCacheDbStats, rebuildCacheDb, deleteCacheDb, CacheCorruptedError, CACHE_SCHEMA_VERSION } from '../lib/cache-db';
import { ConfigKey, CONFIG_KEYS, CONFIG_KEY_HELP, OutputFormat } from '../types';
import { installCompletion, detectShell } from '../lib/completion';

function availableConfigKeysHelp(): string {
  return 'Available keys:\n' + CONFIG_KEYS.map(k => `  ${k.padEnd(18)} - ${CONFIG_KEY_HELP[k]}`).join('\n');
}

async function invalidateChannelCache(): Promise<void> {
  // Per-channel completion caches (video-id, playlist-id) are channel-specific.
  // When the default channel changes, wipe them all so stale IDs aren't suggested.
  //
  // This runs after the new channel has already been written, so a failure here
  // must not be reported as the setting having failed. It also must not be
  // silent: the surviving cache will keep offering the previous channel's IDs
  // until it is removed by hand.
  const failures: string[] = [];

  try {
    const entries = await fs.readdir(CACHE_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const cachePath = path.join(CACHE_DIR, entry.name, 'completion_cache.json');
        try {
          await unlinkIfPresent(cachePath);
        } catch (err) {
          failures.push(`${cachePath}: ${(err as Error).message}`);
        }
      }
    }
  } catch (err) {
    // ENOENT means cache/ was never created, so there is nothing to invalidate.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      failures.push(`${CACHE_DIR}: cannot list per-channel caches: ${(err as Error).message}`);
    }
  }

  if (failures.length > 0) {
    warning(
      `Default channel updated, but ${failures.length} stale completion cache(s) could not be removed:\n` +
      failures.map(f => `  ${f}`).join('\n') +
      `\nTab completion may suggest the previous channel's IDs until you run: staqan-yt cache clean`
    );
  }
}

interface ConfigOptions {
  show?: boolean;
  install?: boolean;
  print?: boolean;
  output?: OutputFormat;
  cacheStatus?: boolean;
  cacheRebuild?: boolean;
  cacheClear?: boolean;
}

/**
 * Config command handler
 * Supports: config set <key> <value>, config get <key>, config list, config completion <shell>
 */
async function configCommand(
  action?: string,
  key?: string,
  value?: string,
  options?: ConfigOptions
): Promise<void> {
  const outputFormat = await getOutputFormat(options?.output);

  // Handle --show flag (list all settings)
  if (options?.show || action === 'list' || !action) {
    const config = await getConfig();
    // getConfigValue returns undefined when lock.timeout was never explicitly
    // stored, so we correctly show "(default)" only when the user hasn't set it.
    const explicitLockTimeout = await getConfigValue('lock.timeout');

    if (outputFormat !== 'pretty') {
      await writeStdout(formatData([
        { key: 'default.channel', value: config.default?.channel ?? null },
        { key: 'default.output', value: config.default?.output ?? 'pretty' },
        { key: 'lock.timeout', value: explicitLockTimeout !== undefined ? Number(explicitLockTimeout) : DEFAULT_LOCK_TIMEOUT_MS },
      ], outputFormat) + '\n');
      return;
    }

    console.log(chalk.bold('\nCurrent Configuration:'));
    console.log('');
    console.log(chalk.cyan('default.channel:') + '  ' + (config.default?.channel || chalk.dim('(not set)')));
    console.log(chalk.cyan('default.output:') + '   ' + (config.default?.output || chalk.dim('pretty')));
    const lockTimeoutDisplay = explicitLockTimeout === undefined
      ? chalk.dim(`${DEFAULT_LOCK_TIMEOUT_MS}ms (default)`)
      : `${explicitLockTimeout}ms`;
    console.log(chalk.cyan('lock.timeout:') + '     ' + lockTimeoutDisplay);
    console.log('');
    return;
  }

  // Handle 'set' action
  if (action === 'set') {
    if (!key || !value) {
      throw new Error(`Usage: staqan-yt config set <key> <value>\n${availableConfigKeysHelp()}`);
    }

    // Validate key
    if (!CONFIG_KEYS.includes(key as ConfigKey)) {
      throw new Error(`Invalid config key: ${key}\n${availableConfigKeysHelp()}`);
    }

    await setConfigValue(key as ConfigKey, value);
    if (key === 'default.channel') {
      await invalidateChannelCache();
    }
    if (outputFormat !== 'pretty') {
      await writeStdout(formatData([{ key, value }], outputFormat) + '\n');
    }
    const displayValue = key === 'lock.timeout' ? `${value}ms` : value;
    success(`Set ${chalk.cyan(key)} = ${chalk.yellow(displayValue)}`);
    return;
  }

  // Handle 'get' action
  if (action === 'get') {
    if (!key) {
      throw new Error('Usage: staqan-yt config get <key>');
    }

    if (!CONFIG_KEYS.includes(key as ConfigKey)) {
      throw new Error(`Invalid config key: ${key}\n${availableConfigKeysHelp()}`);
    }

    const currentValue = await getConfigValue(key as ConfigKey);

    // 'text' and 'pretty' keep the raw-value contract (`config get x` has
    // always printed just the value — scripts depend on it).
    if (outputFormat !== 'pretty' && outputFormat !== 'text') {
      await writeStdout(formatData([{ key, value: currentValue ?? null }], outputFormat) + '\n');
      return;
    }

    if (currentValue !== undefined) {
      console.log(key === 'lock.timeout' ? `${currentValue}ms` : currentValue);
    } else {
      info(`${key} is not set`);
    }
    return;
  }

  // Handle 'completion' action
  if (action === 'completion') {
    // Determine shell type
    let shell: 'bash' | 'zsh';
    if (key && ['bash', 'zsh'].includes(key)) {
      shell = key as 'bash' | 'zsh';
    } else if (key === 'auto' || !key) {
      const detected = detectShell();
      if (detected === 'auto') {
        throw new Error('Could not detect shell type. Please specify bash or zsh.');
      }
      shell = detected;
      info(`Auto-detected shell: ${shell}`);
    } else {
      throw new Error(
        `Invalid shell type: ${key}\n` +
        'Usage: staqan-yt config completion <bash|zsh|auto> [--install|--print]'
      );
    }

    const install = options?.install || false;
    options?.print || false; // Reserved for future use

    await installCompletion(shell, !install);
    return;
  }

  // Handle 'cache' action — maintenance for the disposable per-channel cache.
  // Scoped to the selected channel's ID. Operations are named flags, never
  // positional: see docs/development/architecture.md.
  if (action === 'cache') {
    const selected = [options?.cacheStatus, options?.cacheRebuild, options?.cacheClear]
      .filter(Boolean).length;
    if (selected > 1) {
      throw new Error('Use only one cache operation flag at a time.');
    }
    const sub = options?.cacheRebuild ? 'rebuild'
      : options?.cacheClear ? 'clear'
      : 'status';

    const channelId = await getChannelId(await requireChannel());

    if (sub === 'clear') {
      const deleted = await deleteCacheDb(channelId);
      success(deleted ? 'Cache cleared (report archive untouched)' : 'No cache to clear');
      return;
    }

    if (sub === 'rebuild') {
      const stats = await rebuildCacheDb(channelId);
      success(`Cache rebuilt: ${stats.reports} reports / ${stats.rows} rows`);
      await writeStdout(
        (outputFormat === 'pretty' || outputFormat === 'json'
          ? formatJson(stats)
          : formatData([stats], outputFormat)) + '\n'
      );
      return;
    }

    // status: an absent cache is normal and is built from the report archive;
    // a broken one is reported and never touched without the user's command.
    let stats;
    try {
      stats = await getCacheDbStats(channelId);
    } catch (err) {
      if (err instanceof CacheCorruptedError) {
        throw new Error(
          `Cache is corrupted; rebuild it with: staqan-yt config cache --rebuild\n${(err as Error).message}`
        );
      }
      throw err;
    }
    if (!stats) {
      info('No cache yet; building it from the report archive');
      stats = await rebuildCacheDb(channelId);
    }
    if (!stats.current) {
      info(`Upgrading cache to newer version (v${CACHE_SCHEMA_VERSION})`);
      stats = await rebuildCacheDb(channelId);
    }
    await writeStdout(
      (outputFormat === 'pretty' || outputFormat === 'json'
        ? formatJson(stats)
        : formatData([stats], outputFormat)) + '\n'
    );
    return;
  }

  // Invalid action
  throw new Error(
    `Unknown action: ${action}\n` +
    'Usage:\n' +
    '  staqan-yt config list              - Show all configuration\n' +
    '  staqan-yt config set <key> <value> - Set a configuration value\n' +
    '  staqan-yt config get <key>         - Get a configuration value\n' +
    '  staqan-yt config completion <bash|zsh|auto> [--install|--print]\n' +
    '  staqan-yt config cache [--status|--rebuild|--clear] - Maintain the local cache'
  );
}

export = configCommand;
