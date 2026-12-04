const fs = require('node:fs/promises')
const path = require('node:path')
const { withDangerousMod } = require('@expo/config-plugins')

module.exports = function withMarkdownLinkFont(config) {
  return withDangerousMod(config, ['android', async config => {
    const { projectRoot, platformProjectRoot } = config.modRequest
    const font = 'DshLinkIcons.otf'
    const fontsDir = path.join(platformProjectRoot, 'app', 'src', 'main', 'assets', 'fonts')
    await fs.mkdir(fontsDir, { recursive: true })
    await fs.copyFile(path.join(projectRoot, 'assets', font), path.join(fontsDir, font))
    // JetBrains Mono is bundled so code blocks keep a true monospace face even on
    // ROMs whose theme engine replaces the generic `monospace` family (ColorOS).
    // The names follow ReactFontManager's asset convention so React Native picks
    // regular/bold/italic/bold_italic styles up without JS-side registration.
    // Assumes the monorepo layout: apps/android must live at <repoRoot>/apps/android.
    const monoSourceDir = path.join(projectRoot, '..', '..', 'packages', 'app-core', 'assets', 'fonts', 'jetbrains-mono')
    const monoFonts = [
      ['JetBrainsMono-Regular.ttf', 'JetBrainsMono.ttf'],
      ['JetBrainsMono-Bold.ttf', 'JetBrainsMono_bold.ttf'],
      ['JetBrainsMono-Italic.ttf', 'JetBrainsMono_italic.ttf'],
      ['JetBrainsMono-BoldItalic.ttf', 'JetBrainsMono_bold_italic.ttf'],
    ]
    for (const [sourceName, targetName] of monoFonts) {
      await fs.copyFile(path.join(monoSourceDir, sourceName), path.join(fontsDir, targetName))
    }
    return config
  }])
}
