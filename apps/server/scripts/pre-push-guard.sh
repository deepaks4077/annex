#!/bin/sh
# AlexAgent pre-push hook: local release -> shared main, plus v-tags on release.
# Install with: bun run release:install-guard
#
# git gives one line per ref on stdin: <local ref> <local sha> <remote ref> <remote sha>
zero=0000000000000000000000000000000000000000
status=0
while read -r local_ref local_sha remote_ref remote_sha; do
  [ -z "$local_ref" ] && continue
  if [ "$local_sha" = "$zero" ]; then
    echo "release guard: deleting remote refs is not allowed. Nothing was pushed." >&2
    status=1
    continue
  fi
  case "$local_ref:$remote_ref" in
    refs/heads/release:refs/heads/main) ;;
    refs/tags/v*:refs/tags/v*)
      if [ "$local_ref" != "$remote_ref" ]; then
        echo "release guard: a version tag must keep its name. Nothing was pushed." >&2
        status=1
        continue
      fi
      commit=$(git rev-parse --verify "$local_sha^{commit}") || exit 1
      if ! git merge-base --is-ancestor "$commit" refs/heads/release; then
        echo "release guard: version tags must point to a commit on local release. Nothing was pushed." >&2
        status=1
        continue
      fi
      # Lightweight tags have no tagger. Check each annotated tag, including nested tags.
      object=$local_sha
      while [ "$(git cat-file -t "$object")" = tag ]; do
        tag_data=$(git cat-file tag "$object") || exit 1
        tagger=$(printf '%s\n' "$tag_data" | sed -n '/^$/q; s/^tagger .* <\([^<>]*\)> .*$/\1/p')
        if ! printf '%s\n' "$tagger" | grep -qiE '^[^[:space:]<>@]+@users\.noreply\.github\.com$'; then
          echo "release guard: annotated taggers must use a GitHub noreply email. Nothing was pushed." >&2
          status=1
          break
        fi
        object=$(printf '%s\n' "$tag_data" | sed -n '1s/^object //p')
      done
      ;;
    *)
      echo "release guard: refusing $local_ref to $remote_ref. Push only release:main and v-tags on release. Nothing was pushed." >&2
      status=1
      continue
      ;;
  esac
  commit=$(git rev-parse --verify "$local_sha^{commit}") || exit 1
  # Inspect every reachable commit, including history already present on the remote.
  commits=$(git rev-list "$commit") || exit 1
  for c in $commits; do
    paths=$(git ls-tree -r --name-only "$c") || exit 1
    if printf '%s\n' "$paths" | grep -qE '^(docs|mockups)/'; then
      echo "release guard: commit $(git rev-parse --short "$c") contains docs/ or mockups/. Nothing was pushed." >&2
      status=1
      break
    fi
    # Same address check as release-check.ts; inspect raw identities, without mailmap rewriting.
    emails=$(git show -s --format='%ae%n%ce' "$c") || exit 1
    if [ "$(printf '%s\n' "$emails" | grep -icE '^[^[:space:]<>@]+@users\.noreply\.github\.com$')" != 2 ]; then
      echo "release guard: release author and committer must use a GitHub noreply email. Find it in GitHub > Settings > Emails. Nothing was pushed." >&2
      status=1
      break
    fi
  done
done
exit $status
