# Flatpak build for opengit

The manifest [`ai.opengit.desktop.yml`](ai.opengit.desktop.yml) builds opengit from source on `org.freedesktop.Platform//26.08` with `org.electronjs.Electron2.BaseApp//26.08` and `org.freedesktop.Sdk.Extension.node24//26.08`, bundling `git` 2.56.1 inside `/app`.

## Prerequisites (Linux)

```sh
sudo apt-get install -y flatpak flatpak-builder
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
flatpak install --user -y flathub \
  org.freedesktop.Platform//26.08 \
  org.freedesktop.Sdk//26.08 \
  org.electronjs.Electron2.BaseApp//26.08 \
  org.freedesktop.Sdk.Extension.node24//26.08
```

## Build a `.flatpak` bundle locally

Always keep the `flatpak-builder` state, repo, and build directories outside the repository checkout (e.g. in `/tmp`) so the manifest's `type: dir` source does not copy temporary build artifacts.

```sh
flatpak-builder \
  --user \
  --force-clean \
  --state-dir=/tmp/opengit-flatpak-state \
  --repo=/tmp/opengit-flatpak-repo \
  /tmp/opengit-flatpak-build \
  flatpak/ai.opengit.desktop.yml

mkdir -p flatpak-release
flatpak build-bundle \
  /tmp/opengit-flatpak-repo \
  "flatpak-release/opengit-0.1.0-$(uname -m).flatpak" \
  ai.opengit.desktop \
  --runtime-repo=https://flathub.org/repo/flathub.flatpakrepo
```

## Install and verify

```sh
flatpak install --user -y "flatpak-release/opengit-0.1.0-$(uname -m).flatpak"

# Verify bundled git and HTTPS support inside the sandbox
flatpak run --command=git ai.opengit.desktop --version

# Verify sandbox permissions and opengit:// protocol registration
flatpak info --show-permissions ai.opengit.desktop
xdg-mime query default x-scheme-handler/opengit

# Launch the app
flatpak run ai.opengit.desktop
```
