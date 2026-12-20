import test from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS, COMMAND_OPTIONS, completionScript, SHELLS } from '../src/completions.ts';

test('completions: every shell mentions every command and its options', () => {
  for (const shell of SHELLS) {
    const script = completionScript(shell);
    for (const command of COMMANDS) {
      assert.ok(script.includes(command), `${shell} is missing command ${command}`);
      for (const option of COMMAND_OPTIONS[command] as readonly string[]) {
        const named = script.includes(option) || script.includes(`-l ${option.slice(2)}`);
        assert.ok(named, `${shell} is missing ${command} ${option}`);
      }
    }
  }
});

test('completions: scripts use each shell native mechanism', () => {
  assert.match(completionScript('bash'), /complete -o bashdefault -o default -F _archiveit archiveit/);
  assert.match(completionScript('zsh'), /^#compdef archiveit\n/);
  assert.match(completionScript('zsh'), /_arguments -C/);
  assert.match(completionScript('fish'), /^# fish completion for archiveit/m);
  assert.match(completionScript('fish'), /complete -c archiveit/);
  assert.match(completionScript('pwsh'), /Register-ArgumentCompleter -Native -CommandName archiveit/);
});

test('completions: the completions command offers every shell', () => {
  for (const shell of SHELLS) {
    for (const other of SHELLS) {
      assert.ok(completionScript(shell).includes(other), `${shell} does not offer ${other}`);
    }
  }
});
