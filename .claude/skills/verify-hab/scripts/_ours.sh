# Sourced helper: is_our_stack <pid> <physical-run-dir>
# True when <pid> is alive and runs stack.mjs with a run-dir argument that resolves to the
# same physical directory, whatever form either side was given in (/tmp vs /private/tmp on
# macOS, a symlinked dir, or a path relative to the process's own working directory).
# stack.mjs refuses a run dir with whitespace, so the argument ends at the first space.
is_our_stack() {
  local pid=$1 want=$2 cmd arg cwd
  kill -0 "$pid" 2>/dev/null || return 1
  cmd=$(ps -o command= -p "$pid" 2>/dev/null) || return 1
  case "$cmd" in *"stack.mjs "*) ;; *) return 1 ;; esac
  arg=${cmd#*stack.mjs }; arg=${arg%% *}
  case "$arg" in
    /*) ;;
    *) cwd=$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)
       [ -n "$cwd" ] || cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null) || return 1
       arg="$cwd/$arg" ;;
  esac
  [ "$(cd "$arg" 2>/dev/null && pwd -P)" = "$want" ]
}
