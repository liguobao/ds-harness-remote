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
    return config
  }])
}
