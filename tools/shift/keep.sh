git config user.name github-actions && git config user.email 41898282+github-actions[bot]@users.noreply.github.com
git add -f shift-out/$1 && git commit -qm "Shift probe: $1" || exit 0
for i in 1 2 3 4 5; do git pull -q --rebase origin "$GITHUB_REF_NAME" && git push -q origin "HEAD:$GITHUB_REF_NAME" && exit 0; sleep 5; done; exit 1
