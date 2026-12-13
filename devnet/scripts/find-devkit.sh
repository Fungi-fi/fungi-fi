# Prints the path of the Yaci DevKit Docker distribution's bin/devkit.sh, or
# fails with a hint. Looks in $YACI_DEVKIT_HOME (default ~/yaci-devkit) and one
# folder below it, since unzipping often adds a yaci-devkit-<version>/ level.
home="${YACI_DEVKIT_HOME:-$HOME/yaci-devkit}"
for f in "$home/bin/devkit.sh" "$home"/*/bin/devkit.sh; do
  if [ -f "$f" ]; then echo "$f"; exit 0; fi
done
echo "No Yaci DevKit Docker distribution in $home (set YACI_DEVKIT_HOME). See devnet/README.md, 'Windows'." >&2
exit 1
