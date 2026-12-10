cask "astra-navi" do
  version "1.0.0-beta.1"

  on_arm do
    sha256 "REPLACE_WITH_RELEASE_SHA256_MACOS_ARM64_DMG"

    url "https://github.com/bwiemz/astra-navi-desktop/releases/download/v#{version}/Astra.Navi.Desktop-#{version}-arm64.dmg",
        verified: "github.com/bwiemz/astra-navi-desktop/"
  end
  on_intel do
    sha256 "REPLACE_WITH_RELEASE_SHA256_MACOS_X64_DMG"

    url "https://github.com/bwiemz/astra-navi-desktop/releases/download/v#{version}/Astra.Navi.Desktop-#{version}-x64.dmg",
        verified: "github.com/bwiemz/astra-navi-desktop/"
  end

  name "Astra Navi Desktop"
  desc "Local-first AI desktop companion with 3D VRM/MMD avatar and explicit permission gating"
  homepage "https://github.com/bwiemz/astra-navi-desktop"

  livecheck do
    url :url
    strategy :github_latest
  end

  auto_updates false
  depends_on macos: ">= :sonoma"

  app "Astra Navi Desktop.app"

  zap trash: [
    "~/Library/Application Support/astra-navi-desktop",
    "~/Library/Caches/app.astranavi.Desktop",
    "~/Library/Caches/app.astranavi.Desktop.ShipIt",
    "~/Library/Logs/astra-navi-desktop",
    "~/Library/Preferences/app.astranavi.Desktop.plist",
    "~/Library/Saved Application State/app.astranavi.Desktop.savedState",
  ]

  caveats <<~EOS
    Astra Navi Desktop (app.astranavi.Desktop, MIT license) runs local-first with zero
    background telemetry. Signed & notarized Apple Silicon (arm64) and Intel (x64) DMGs
    ship without bundled multi-GB language models; download optional local weights on
    demand in Settings -> Mind.

    In-app updates disable automatically for Homebrew-managed installs. Upgrade via:
      brew upgrade --cask astra-navi
  EOS
end
