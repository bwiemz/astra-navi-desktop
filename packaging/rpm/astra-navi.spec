# Fedora / RHEL RPM specification for Astra Navi Desktop
# Canonical App ID: app.astranavi.Desktop
# Privacy posture: Local-first on-device inference & encrypted local memory; zero telemetry by default.

%global upstream_version 1.0.0-beta.4
%global app_id app.astranavi.Desktop
%global debug_package %{nil}
%global __brp_strip %{nil}

%ifarch aarch64
%global release_arch_suffix -arm64
%else
%global release_arch_suffix %{nil}
%endif

Name:           astra-navi-desktop
Version:        1.0.0~beta.4
Release:        1%{?dist}
Summary:        Local-first AI desktop companion with 3D VRM/MMD avatar

License:        MIT
URL:            https://github.com/bwiemz/astra-navi-desktop
ExclusiveArch:  x86_64 aarch64

Source0:        https://github.com/bwiemz/astra-navi-desktop/releases/download/v%{upstream_version}/Astra.Navi.Desktop-%{upstream_version}%{release_arch_suffix}.AppImage
Source1:        app.astranavi.Desktop.desktop
Source2:        app.astranavi.Desktop.metainfo.xml
Source3:        LICENSE

BuildRequires:  desktop-file-utils
BuildRequires:  libappstream-glib
Requires:       alsa-lib
Requires:       gtk3
Requires:       libnotify
Requires:       libsecret
Requires:       libXScrnSaver
Requires:       libXtst
Requires:       nss
Requires:       xdg-utils
Recommends:     bubblewrap
Recommends:     fd-find
Recommends:     poppler-utils
Recommends:     ripgrep

%description
Astra Navi Desktop (%{app_id}) is an open-source, local-first AI desktop
navigator with an original 3D VRM/MMD companion avatar, encrypted on-device
memory, explicit per-action permission gating, and live MCP tool integration.

All local inference and memory stay on-device by default with zero background
telemetry. Large open-weight language models are downloaded on demand inside
Settings -> Mind and are never bundled into this RPM package.

%prep
%setup -q -c -T
cp -p %{SOURCE0} ./astra-navi.AppImage
chmod +x ./astra-navi.AppImage
./astra-navi.AppImage --appimage-extract >/dev/null

%build
# Packaged from verified upstream release archive; no rebuild required.

%install
install -dm755 %{buildroot}/opt/%{name}
cp -a squashfs-root/. %{buildroot}/opt/%{name}/

install -dm755 %{buildroot}%{_bindir}
cat > %{buildroot}%{_bindir}/%{name} <<'EOF'
#!/usr/bin/env sh
exec /opt/astra-navi-desktop/astra-navi-desktop "$@"
EOF
chmod 755 %{buildroot}%{_bindir}/%{name}

# Marker recognized by detectManagedDistributionChannel() so in-app updates auto-disable.
install -dm755 %{buildroot}%{_datadir}/%{name}
printf 'rpm\n' > %{buildroot}%{_datadir}/%{name}/.rpm-managed

install -Dm644 %{SOURCE1} %{buildroot}%{_datadir}/applications/%{app_id}.desktop
install -Dm644 %{SOURCE2} %{buildroot}%{_metainfodir}/%{app_id}.metainfo.xml
install -Dm644 squashfs-root/resources/assets/icon.png \
  %{buildroot}%{_datadir}/icons/hicolor/256x256/apps/%{app_id}.png
cp -p %{SOURCE3} ./LICENSE

%check
desktop-file-validate %{buildroot}%{_datadir}/applications/%{app_id}.desktop
appstream-util validate-relax --nonet %{buildroot}%{_metainfodir}/%{app_id}.metainfo.xml

%files
%license LICENSE
%{_bindir}/%{name}
/opt/%{name}/
%{_datadir}/%{name}/.rpm-managed
%{_datadir}/applications/%{app_id}.desktop
%{_metainfodir}/%{app_id}.metainfo.xml
%{_datadir}/icons/hicolor/256x256/apps/%{app_id}.png

%changelog
* Fri Dec 18 2026 Astra Navi Contributors <maintainers@astranavi.app> - 1.0.0~beta.4-1
- Astra Navi Desktop 1.0.0-beta.4 (Roadmap v6.0-v6.4 complete with 32/32 mounted desktop controls, real @matter/main smart-home, CI Quint+Verus+Z3 formal verification, Dreaming 3.0 DurableUn, Household 4-partition vaults, 4-device continuity, Bi-Temporal Project Graph + RepoGraph AST + Fading Co-Pilot, AAIF A2A Personal Fleet, §39 N=3 RTX PRO 4500 proof, and Pre-v7 Entry Gates G7.2-G7.4)

* Wed Dec 16 2026 Astra Navi Contributors <maintainers@astranavi.app> - 1.0.0~beta.3-1
- Astra Navi Desktop 1.0.0-beta.3 (unified main/next, Audit Findings #1-#4 + #289/#292 fixes, dual-field CLAIMS honesty CI gate, agent-blind held-out attack harness, fresh N=3 248-case GPU baseline)

* Tue Dec 15 2026 Astra Navi Contributors <maintainers@astranavi.app> - 1.0.0~beta.2-1
- Astra Navi Desktop 1.0.0-beta.2 (Skydive co-working, pre-emission truth verification, GPU neural animation, durable SDFT, hardened release signing)

* Thu Dec 10 2026 Astra Navi Contributors <maintainers@astranavi.app> - 1.0.0~beta.1-1
- Initial Fedora/RHEL RPM specification for Astra Navi Desktop 1.0.0-beta.1 (x86_64 and aarch64)
