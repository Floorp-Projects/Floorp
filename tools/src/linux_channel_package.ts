// SPDX-License-Identifier: MPL-2.0

const DISPLAY_NAMES = {
  stable: "Floorp",
  daylight: "Floorp Daylight",
  starlight: "Floorp Starlight",
} as const;

type Flavor = keyof typeof DISPLAY_NAMES;

interface PackageOverlayFile {
  path: string;
  mode: number;
  content: string;
}

function readAppSection(applicationIni: string): Map<string, string> {
  const fields = new Map<string, string>();
  let appSeen = false;
  let inApp = false;
  for (const rawLine of applicationIni.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inApp = line === "[App]";
      if (inApp && appSeen) {
        throw new Error("Duplicate [App] in application.ini");
      }
      appSeen ||= inApp;
    } else if (inApp) {
      const field = /^([A-Za-z][A-Za-z0-9]*)\s*=\s*(.*)$/.exec(line);
      if (!field) throw new Error("Invalid [App] field in application.ini");
      const [, key, value] = field;
      if (fields.has(key)) {
        throw new Error(`Duplicate [App] ${key} in application.ini`);
      }
      fields.set(key, value);
    }
  }
  if (!appSeen) throw new Error("Missing [App] in application.ini");
  return fields;
}

function snapshotFiles(
  packageName: string,
  displayName: string,
  dbusName: string,
): PackageOverlayFile[] {
  const command = `/usr/bin/${packageName}`;
  const desktop = `[Desktop Entry]
Version=1.0
Type=Application
Name=${displayName}
GenericName=Web Browser
Exec=${command} %u
TryExec=${command}
Terminal=false
Icon=${packageName}
StartupWMClass=${packageName}
DBusActivatable=false
StartupNotify=true
Categories=Network;WebBrowser;
MimeType=application/json;application/pdf;application/rdf+xml;application/rss+xml;application/x-xpinstall;application/xhtml+xml;application/xml;audio/flac;audio/ogg;audio/webm;image/avif;image/gif;image/jpeg;image/png;image/svg+xml;image/webp;text/html;text/xml;video/ogg;video/webm;x-scheme-handler/http;x-scheme-handler/https;
Actions=new-window;new-private-window;open-profile-manager;

[Desktop Action new-window]
Name=New Window
Exec=${command} --new-window %u

[Desktop Action new-private-window]
Name=New Private Window
Exec=${command} --private-window %u

[Desktop Action open-profile-manager]
Name=Open Profile Manager
Exec=${command} --ProfileManager
`;
  const launcher = (entry: string) =>
    `#!/bin/sh
set -eu
target=$(readlink -f -- "$0")
export MOZ_APP_LAUNCHER=${entry}
export MOZ_DBUS_APP_NAME=${dbusName}
unset MOZ_APP_REMOTINGNAME XUL_APP_FILE
exec "\${target%/*}/floorp" "$@"
`;

  return [
    // Mach selects the template by [App] Name and installs it by package name.
    { path: "templates/floorp.desktop", mode: 0o644, content: desktop },
    { path: "runtime/firefox", mode: 0o755, content: launcher(command) },
    {
      path: `runtime/${packageName}`,
      mode: 0o755,
      content: launcher('"$target"'),
    },
    // Gecko's default scripts register both browser alternatives at priority
    // 100. Snapshots must leave the user's current browser selection alone.
    ...["postinst", "prerm"].map((name) => ({
      path: `templates/${name}.in`,
      mode: 0o755,
      content: "#!/bin/sh -e\nexit 0\n",
    })),
  ];
}

export function planLinuxChannelPackage(
  requestedFlavor: string,
  applicationIni: string,
  expectedBuildId: string,
) {
  if (!Object.hasOwn(DISPLAY_NAMES, requestedFlavor)) {
    throw new Error("Invalid Linux product flavor");
  }
  if (!/^[0-9]{14}$/.test(expectedBuildId)) {
    throw new Error("Expected BuildID must be 14 decimal digits");
  }
  const flavor = requestedFlavor as Flavor;
  const displayName = DISPLAY_NAMES[flavor];
  const stable = flavor === "stable";
  const packageName = stable ? "floorp" : `floorp-${flavor}`;
  const runtimeProfile = displayName.replace(" ", "-");
  const fields = readAppSection(applicationIni);
  for (
    const [key, expected] of Object.entries({
      Name: "Floorp",
      Vendor: "Ablaze",
      BuildID: expectedBuildId,
      Profile: runtimeProfile,
      RemotingName: packageName,
    })
  ) {
    if (fields.get(key) !== expected) {
      throw new Error(
        `Runtime application.ini ${key} does not match ${flavor}`,
      );
    }
  }

  const dbusName = stable ? "floorp" : `floorp_${flavor}`;
  const dbusInterface = `org.mozilla.${dbusName}`;
  const installDirectory = `/usr/lib/${packageName}`;
  return {
    schemaVersion: 1,
    flavor,
    buildId: expectedBuildId,
    displayName,
    packageName,
    installDirectory,
    command: `/usr/bin/${packageName}`,
    debLauncher: `${installDirectory}/firefox`,
    runtimeExecutable: `${installDirectory}/floorp`,
    tarLauncher: stable ? "floorp" : packageName,
    runtimeProfile,
    desktopId: `${packageName}.desktop`,
    desktopIconName: packageName,
    wmClass: packageName,
    dbusInterface,
    dbusObjectPath: `/org/mozilla/${dbusName}/Remote`,
    files: stable ? [] : snapshotFiles(packageName, displayName, dbusName),
  };
}
