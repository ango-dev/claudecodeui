import assert from 'node:assert/strict';
import test from 'node:test';

import { buildPluginEnv as buildPluginEnvUntyped } from '@/modules/plugins/plugin-process.service.js';

// The service is untyped (@ts-nocheck); its result is a plain environment map.
const buildPluginEnv = (name: string) => buildPluginEnvUntyped(name) as Record<string, string | undefined>;

const NETWORK_KEYS = [
  'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy',
  'ALL_PROXY', 'all_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE', 'NODE_USE_ENV_PROXY', 'LANG', 'TZ',
];
const SECRET_KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GITHUB_TOKEN', 'JWT_SECRET', 'API_KEY', 'AWS_SECRET_ACCESS_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];

function withEnv(values: Record<string, string>, run: () => void): void {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

test('plugin servers get the host\'s proxy, CA, locale and time zone settings', () => {
  const values = Object.fromEntries(NETWORK_KEYS.map((key) => [key, `value-of-${key}`]));
  withEnv(values, () => {
    const env = buildPluginEnv('usage');
    for (const key of NETWORK_KEYS) {
      assert.equal(env[key], `value-of-${key}`, key);
    }
    assert.equal(env.PLUGIN_NAME, 'usage');
    assert.equal(env.PATH, process.env.PATH);
  });
});

test('plugin servers never get API keys, tokens or other host secrets', () => {
  const values = Object.fromEntries(SECRET_KEYS.map((key) => [key, 'secret']));
  withEnv(values, () => {
    const env = buildPluginEnv('usage');
    for (const key of SECRET_KEYS) {
      assert.equal(env[key], undefined, key);
    }
    assert.ok(!Object.values(env).includes('secret'));
  });
});

test('unset network variables are left out rather than passed as undefined', () => {
  const saved = process.env.ALL_PROXY;
  delete process.env.ALL_PROXY;
  try {
    assert.equal(Object.hasOwn(buildPluginEnv('usage'), 'ALL_PROXY'), false);
  } finally {
    if (saved !== undefined) process.env.ALL_PROXY = saved;
  }
});

test('fetch() in a plugin uses the host\'s proxy unless the operator chose otherwise', () => {
  const keys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NODE_USE_ENV_PROXY'];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    assert.equal(buildPluginEnv('usage').NODE_USE_ENV_PROXY, undefined);
    process.env.HTTPS_PROXY = 'http://proxy.internal:3128';
    assert.equal(buildPluginEnv('usage').NODE_USE_ENV_PROXY, '1');
    process.env.NODE_USE_ENV_PROXY = '0';
    assert.equal(buildPluginEnv('usage').NODE_USE_ENV_PROXY, '0');
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
