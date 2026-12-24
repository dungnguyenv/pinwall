import { describe, expect, test } from 'vitest';
import { hostAllowed, isHostPattern } from '../../src/webhooks/hosts.ts';

describe('isHostPattern', () => {
  test.each(['agent.example.com', '*.example.com', '*.internal', '*', 'xn--bcher-kva.example'])(
    'accepts %s',
    (entry) => expect(isHostPattern(entry)).toBe(true),
  );
  test.each([
    '',
    'https://a.example',
    'a.example:443',
    'a.example/path',
    '10.0.0.1',
    '[::1]',
    '::1',
    'localhost',
    '*.',
    '*.1',
    'a.*.example',
    '**.example.com',
    'a..example',
    '-a.example',
    'bücher.example',
  ])('refuses %j', (entry) => expect(isHostPattern(entry)).toBe(false));
});

describe('hostAllowed', () => {
  test('an exact name allows only itself, whatever its case or a trailing dot', () => {
    const list = ['agent.example.com'];
    expect(hostAllowed(list, 'agent.example.com')).toBe(true);
    expect(hostAllowed(list, 'Agent.Example.com.')).toBe(true);
    expect(hostAllowed(list, 'example.com')).toBe(false);
    expect(hostAllowed(list, 'x.agent.example.com')).toBe(false);
  });

  test('a wildcard allows every name below it, not the name itself nor a lookalike', () => {
    const list = ['*.example.com'];
    expect(hostAllowed(list, 'a.example.com')).toBe(true);
    expect(hostAllowed(list, 'a.b.example.com')).toBe(true);
    expect(hostAllowed(list, 'example.com')).toBe(false);
    expect(hostAllowed(list, 'evil-example.com')).toBe(false);
    expect(hostAllowed(list, 'a.example.com.evil.test')).toBe(false);
  });

  test('* allows every host name, but no address and no bare name', () => {
    expect(hostAllowed(['*'], 'hooks.example.org')).toBe(true);
    for (const host of ['10.0.0.1', '8.8.8.8', '[::1]', 'localhost', '']) {
      expect(hostAllowed(['*'], host)).toBe(false);
    }
  });

  test('an empty list allows nothing', () => {
    expect(hostAllowed([], 'agent.example.com')).toBe(false);
  });
});
