import assert from 'node:assert/strict';
import test from 'node:test';
import { parseClientCommand } from '../account.mjs';

test('client commands keep slash commands and map plain text to HMC-Specifics chat', () => {
  assert.deepEqual(parseClientCommand('/gamemode creative'), { kind: 'command', text: '/gamemode creative', line: '/gamemode creative' });
  assert.deepEqual(parseClientCommand('  /home  '), { kind: 'command', text: '/home', line: '/home' });
  assert.deepEqual(parseClientCommand('/' + 'x'.repeat(255)), { kind: 'command', text: '/' + 'x'.repeat(255), line: '/' + 'x'.repeat(255) });
  assert.deepEqual(parseClientCommand('Hello world'), { kind: 'chat', text: 'Hello world', line: 'msg Hello world' });
  assert.deepEqual(parseClientCommand('  .hello  '), { kind: 'chat', text: '.hello', line: 'msg .hello' });
  assert.deepEqual(parseClientCommand('msg hi'), { kind: 'chat', text: 'msg hi', line: 'msg msg hi' });
  assert.deepEqual(parseClientCommand('x'.repeat(256)), { kind: 'chat', text: 'x'.repeat(256), line: 'msg ' + 'x'.repeat(256) });
});

test('client command input rejects empty, multiline, control-character, and oversized input', () => {
  for (const value of [
    '', '   ', '/', ' / ', '/\n', 'hello\nquit', 'hello\rquit', 'hello\r\nquit', 'hello\tworld', 'hello\u0000world',
    'hello\u001bworld', 'hello\u007fworld', 'hello\u0085world', 'hello\u2028world', 'hello\u2029world',
    'x'.repeat(257), '/' + 'x'.repeat(256), 'a'.repeat(300), null, undefined, 42, ['/help'], { command: '/help' },
  ]) assert.equal(parseClientCommand(value), null, JSON.stringify(value));
});
