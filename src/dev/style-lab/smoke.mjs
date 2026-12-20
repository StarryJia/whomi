import { _electron as electron } from '@playwright/test'
import { resolve, join } from 'node:path'
import { writeFileSync } from 'node:fs'
const dir = process.env.WHOMI_LAB_OUTPUT
const report = { errors: [], shots: [] }
let app, page
try {
  app = await electron.launch({args: [resolve('src/dev/style-lab/desktop.cjs')], env: {...process.env}})
  page = await app.firstWindow()
  page.on('pageerror', e => { console.error(e); report.errors.push(e.message) })
  page.on('console', e => console.log(e.type(), e.text().slice(0,350)))
  await app.evaluate(({BrowserWindow})=> BrowserWindow.getAllWindows()[0].setSize(1280,856))
  const frame = page.frameLocator('iframe')
  page.setDefaultTimeout(8000)
  await frame.locator('.has-ai-panel .cherry-messages').waitFor()
  console.log('initial frame',await frame.locator('body').innerText())
  for (const key of (process.argv[2] || 'ABCDE')) {
    await page.locator('#styles [value='+key+']').click()
    for (const task of ['chat','models','overview']) {
      await page.locator('#pages [value='+task+']').click()
      await frame.locator({ chat:'.has-ai-panel .cherry-messages', models: '.ms-models', overview:'.overview-personality' }[task]).waitFor()
      await page.waitForTimeout(500)
      const file = key+'-'+task+'.png'
      await page.screenshot({ path:join(dir,file) })
      report.shots.push(file)
      console.log(file, await frame.locator('.lab-btn').count())
    }
  }
} catch (error) {
  console.error(error)
  report.errors.push(error.stack)
  if (page) {
    await page.screenshot({path:join(dir,'failure.png')}).catch(console.error)
    for(const f of page.frames()) console.log(await f.locator('body').innerText({timeout:1500}).catch(String).then(s=>s.slice(0,800)))
  }
} finally {
  writeFileSync(join(dir,'report.json'), JSON.stringify(report,null,2))
  await app?.close()
  process.exitCode = report.errors.length ? 1 : 0
}
