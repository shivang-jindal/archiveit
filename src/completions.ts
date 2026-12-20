/** Shells archiveit can emit a completion script for. */
export const SHELLS = ['bash', 'zsh', 'fish', 'pwsh'] as const;
export type Shell = (typeof SHELLS)[number];

/** Commands and the options each accepts, shared by every completion script. */
export const COMMANDS = ['create', 'list', 'extract', 'verify', 'completions'] as const;

export const COMMAND_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  create: ['--exclude'],
  list: ['--json'],
  extract: ['--out', '--force'],
  verify: [],
  completions: [],
};

function bashScript(): string {
  return `# bash completion for archiveit (install: archiveit completions bash > /etc/bash_completion.d/archiveit)
_archiveit() {
  local cur prev command word
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  command=""
  for word in "\${COMP_WORDS[@]:1:COMP_CWORD-1}"; do
    case "$word" in
      create|list|extract|verify|completions) command="$word"; break ;;
    esac
  done
  if [[ -z "$command" ]]; then
    COMPREPLY=( $(compgen -W "create list extract verify completions -h --help -v --version" -- "$cur") )
    return 0
  fi
  if [[ "$command" == completions ]]; then
    COMPREPLY=( $(compgen -W "bash zsh fish pwsh" -- "$cur") )
    return 0
  fi
  case "$prev" in
    --out) COMPREPLY=( $(compgen -d -- "$cur") ); return 0 ;;
    --exclude) return 0 ;;
  esac
  local opts="-h --help"
  case "$command" in
    create) opts="$opts --exclude" ;;
    list) opts="$opts --json" ;;
    extract) opts="$opts --out --force" ;;
  esac
  if [[ "$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "$opts" -- "$cur") )
  else
    COMPREPLY=( $(compgen -f -- "$cur") )
  fi
}
complete -o bashdefault -o default -F _archiveit archiveit
`;
}

function zshScript(): string {
  return `#compdef archiveit
# zsh completion for archiveit (install: archiveit completions zsh > "\${fpath[1]}/_archiveit")
_archiveit() {
  local -a commands
  commands=(
    'create:Archive a file or directory into .zip or .tar.gz'
    'list:Show entries with sizes and compression ratios'
    'extract:Extract an archive into --out'
    'verify:Check every entry in the archive'
    'completions:Print a completion script'
  )
  _arguments -C \\
    '(-h --help)'{-h,--help}'[Show help]' \\
    '(-v --version)'{-v,--version}'[Show the version]' \\
    '1:command:->command' \\
    '*::arg:->args'
  case $state in
    command)
      _describe -t commands 'archiveit command' commands
      ;;
    args)
      case $words[1] in
        create)
          _arguments '--exclude[Skip entries matching a glob]:glob:' '1:archive:_files' '2:source:_files'
          ;;
        list)
          _arguments '--json[Print the manifest as JSON]' '1:archive:_files'
          ;;
        extract)
          _arguments '--out[Output directory]:directory:_directories' '--force[Overwrite existing files]' '1:archive:_files'
          ;;
        verify)
          _arguments '1:archive:_files'
          ;;
        completions)
          _arguments '1:shell:(bash zsh fish pwsh)'
          ;;
      esac
      ;;
  esac
}
_archiveit "$@"
`;
}

function fishScript(): string {
  const seen = '"__fish_seen_subcommand_from create list extract verify completions"';
  const lines = [
    '# fish completion for archiveit (install: archiveit completions fish > ~/.config/fish/completions/archiveit.fish)',
    'complete -c archiveit -f',
    '',
    `complete -c archiveit -n "not ${seen}" -a create -d "Archive a file or directory"`,
    `complete -c archiveit -n "not ${seen}" -a list -d "Show entries with sizes and compression ratios"`,
    `complete -c archiveit -n "not ${seen}" -a extract -d "Extract an archive into --out"`,
    `complete -c archiveit -n "not ${seen}" -a verify -d "Check every entry in the archive"`,
    `complete -c archiveit -n "not ${seen}" -a completions -d "Print a completion script"`,
    '',
    'complete -c archiveit -s h -l help -d "Show help"',
    'complete -c archiveit -s v -l version -d "Show the version"',
    '',
    'complete -c archiveit -n "__fish_seen_subcommand_from create" -l exclude -x -d "Skip entries matching a glob"',
    'complete -c archiveit -n "__fish_seen_subcommand_from list" -l json -d "Print the manifest as JSON"',
    'complete -c archiveit -n "__fish_seen_subcommand_from extract" -l out -x -a "(__fish_complete_directories)" -d "Output directory"',
    'complete -c archiveit -n "__fish_seen_subcommand_from extract" -l force -d "Overwrite existing files"',
    'complete -c archiveit -n "__fish_seen_subcommand_from completions" -a "bash zsh fish pwsh" -d "Shell"',
    'complete -c archiveit -n "not __fish_seen_subcommand_from completions" -a "(__fish_complete_path)" -d "Path"',
  ];
  return `${lines.join('\n')}\n`;
}

function pwshScript(): string {
  return `# pwsh completion for archiveit (add to your $PROFILE: archiveit completions pwsh | Out-String | Invoke-Expression)
Register-ArgumentCompleter -Native -CommandName archiveit -ScriptBlock {
    param($wordToComplete, $commandAst, $cursorPosition)

    $line = $commandAst.ToString().Substring(0, $cursorPosition)
    $tokens = @($line -split '\\s+' | Where-Object { $_ -ne '' })
    $previous = if ($tokens.Count -ge 2) { $tokens[-2] } else { '' }

    $commands = @('create', 'list', 'extract', 'verify', 'completions')
    $command = $tokens | Where-Object { $commands -contains $_ } | Select-Object -First 1

    if (-not $command) {
        @($commands + @('-h', '--help', '-v', '--version')) | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
            [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
        }
        return
    }
    if ($command -eq 'completions') {
        @('bash', 'zsh', 'fish', 'pwsh') | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
            [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
        }
        return
    }
    if ($previous -in @('--out', '--exclude')) { return }

    $options = @('-h', '--help')
    switch ($command) {
        'create'  { $options += '--exclude' }
        'list'    { $options += '--json' }
        'extract' { $options += @('--out', '--force') }
    }
    if ($wordToComplete.StartsWith('-')) {
        $options | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
            [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterName', $_)
        }
    }
}
`;
}

/** Render the completion script for one shell. */
export function completionScript(shell: Shell, program = 'archiveit'): string {
  switch (shell) {
    case 'bash':
      return bashScript().replaceAll('archiveit', program);
    case 'zsh':
      return zshScript().replaceAll('archiveit', program);
    case 'fish':
      return fishScript().replaceAll('archiveit', program);
    case 'pwsh':
      return pwshScript().replaceAll('archiveit', program);
  }
}
