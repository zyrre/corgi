#!/bin/sh
# An example of a workflow's `affected` command, for the made-up project of
# weather.json: the services a change needs redeployed. The Deploy panel runs
# it in the session's checkout, with the paths the merge request changes on
# its input (a line each; also in $DEPLOY_CHANGED, with $DEPLOY_MR and
# $DEPLOY_HEAD), and reads a service a line, with what made it one after a
# tab. This one is for a Go project whose services are the main packages
# under cmd/<service>: a service needs a redeploy when a file of a package
# its binary imports changed (go list -deps), or when go.mod or go.sum did.
set -eu

changed=$(cat)
module=$(sed -n 's/^module //p' go.mod)
for dir in cmd/*/; do
  service=$(basename "$dir")
  deps=$(go list -deps -f '{{if not .Standard}}{{.ImportPath}}{{end}}' "./$dir")
  printf '%s\n' "$changed" | while IFS= read -r path; do
    case $path in
      '' | *_test.go | *.md) continue ;;
      go.mod | go.sum)
        printf '%s\t%s\n' "$service" "$path"
        break
        ;;
    esac
    if printf '%s\n' "$deps" | grep -qx "$module/$(dirname "$path")"; then
      printf '%s\t%s\n' "$service" "$path"
      break
    fi
  done
done
