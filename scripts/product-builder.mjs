import { product } from "../shared/product.mjs";

export function installerBrand(brand) {
  const { name, appId, slug, desktopName, icons, updates } = brand;
  return {
    appId,
    productName: name,
    extraMetadata: { name: slug, productName: name, desktopName },
    artifactName: slug + "-${version}-${arch}.${ext}",
    protocols: [{ name: name + " package install", schemes: brand.schemes }],
    publish: updates ? [{ provider: "github", owner: updates.owner, repo: updates.repo }] : null,
    mac: {
      icon: icons.mac,
      extendInfo: {
        NSMicrophoneUsageDescription: name + " uses the microphone for voice dictation into the composer.",
        NSSpeechRecognitionUsageDescription: name + " transcribes your voice on-device to type messages for you.",
        NSAccessibilityUsageDescription: name + " uses Accessibility when you let a bot control this Mac.",
        NSRemindersFullAccessUsageDescription: name + " lets your bots read and create Reminders on this Mac with your approval.",
        NSRemindersUsageDescription: name + " lets your bots read and create Reminders on this Mac with your approval.",
        NSLocalNetworkUsageDescription: name + " connects to your phones and your other computers on this network and on Tailscale.",
        NSScreenCaptureUsageDescription: name + " uses Screen Recording so bots can see this Mac before acting.",
        NSDownloadsFolderUsageDescription: name + " looks in Downloads for the file your bot saved when you move it here.",
      },
    },
    dmg: { artifactName: slug + "-${version}-${arch}.dmg" },
    win: { icon: icons.win },
    nsis: { shortcutName: name, artifactName: slug + "-${version}-setup.${ext}" },
    linux: {
      icon: icons.linux,
      executableName: brand.linuxExecutable,
      vendor: name,
      desktop: { entry: { Name: name } },
    },
    rpm: { fpm: ["--directories", "/opt/" + name, "--rpm-rpmbuild-define", "_build_id_links none"] },
  };
}

export default installerBrand(product);
