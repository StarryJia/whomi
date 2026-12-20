// Reuse the offline sandbox host, directing it only to this build and its temporary profile.
const { resolve } = require('node:path')
process.env.WHOMI_LAB_OUTPUT ||= resolve('artifacts/whomi-ui/v2/demo')
require('../style-lab/desktop.cjs')
