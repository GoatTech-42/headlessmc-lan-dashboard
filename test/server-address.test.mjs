import assert from 'node:assert/strict';
import test from 'node:test';
import { parseServerAddress } from '../account.mjs';

test('clientServer accepts public and private server hostnames and IPv4 addresses', () => {
  assert.deepEqual(parseServerAddress('mc.example.net'), { host: 'mc.example.net', port: 25565, target: 'mc.example.net' });
  assert.deepEqual(parseServerAddress('mc.example.net:25566'), { host: 'mc.example.net', port: 25566, target: 'mc.example.net:25566' });
  assert.deepEqual(parseServerAddress('play.example.co.uk:25565'), { host: 'play.example.co.uk', port: 25565, target: 'play.example.co.uk:25565' });
  assert.deepEqual(parseServerAddress('127.0.0.1:25565'), { host: '127.0.0.1', port: 25565, target: '127.0.0.1:25565' });
  assert.deepEqual(parseServerAddress('192.168.1.20'), { host: '192.168.1.20', port: 25565, target: '192.168.1.20' });
  assert.deepEqual(parseServerAddress('localhost'), { host: 'localhost', port: 25565, target: 'localhost' });
});

test('clientServer rejects malformed hosts, URLs, command input, and invalid ports', () => {
  for (const value of [
    '', ' mc.example.net', 'mc.example.net ', 'mc.example.net\nquit', 'mc.example.net\r', 'https://mc.example.net',
    'mc.example.net/path', 'mc.example.net?x=1', 'mc.example.net:0', 'mc.example.net:65536', 'mc.example.net:123456',
    'mc.example.net:', 'mc.example.net:25565:1', '-bad.example', 'bad-.example', 'a..example', '256.1.1.1',
    '999.999.999.999:25565', 'bad_host.example', null, 25565, 'a'.repeat(64) + '.example',
    Array(5).fill('a'.repeat(60)).join('.') + '.example',
  ]) assert.equal(parseServerAddress(value), null, String(value));
});
