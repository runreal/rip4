/** The targets that release.yml builds. Alpine is absent: P4API needs glibc. */
export const NPM_TARGETS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"];
