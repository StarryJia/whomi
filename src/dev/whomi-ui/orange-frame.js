// Installed only in the isolated comparison build. No React remounts on selection.
(() => {
  const root = document.documentElement
  let count = 0
  addEventListener('message', e => {
    if (e.source !== parent || !e.data?.variant) return
    root.dataset.variant = e.data.variant
    if (e.data.count) count = e.data.count
    if (e.data.sample) prepareSample()
  })
  addEventListener('keydown', e => {
    if (e.altKey && !e.ctrlKey && !e.metaKey && /^Digit[1-5]$/.test(e.code) && Number(e.code[5]) <= count) {
      e.preventDefault()
      parent.postMessage({choice: Number(e.code[5]) - 1}, '*')
    }
  })
  parent.postMessage({variantReady: true}, '*')

  // Settings normally hides the current conversation. In this separate sample only,
  // retain its paint without altering navigation, aria-current or the selected ID.
  function prepareSample() {
    let last = '1'
    let selectPreset = true
    function update() {
      const current = document.querySelector('.conversation-item[aria-current=true]')
      if (current) last = current.dataset.listId
      const settings = document.querySelector('.settings-page')
      for (const row of document.querySelectorAll('.conversation-item')) {
        row.toggleAttribute('data-sample-current', !!settings && row.dataset.listId === last)
      }
      if (!selectPreset) return
      const preset = Array.from(document.querySelectorAll('.ms-provider')).find(row => row.textContent.includes('智谱开放平台'))
      if (preset) {
        selectPreset = false
        preset.click()
        root.classList.add('ui-comparison')
      }
    }
    addEventListener('message', e => {
      if (e.source !== parent || !e.data?.restoreSample || document.querySelector('dialog[open],.ant-drawer-open')) return
      selectPreset = true
      update()
    })
    const watch = new MutationObserver(update)
    watch.observe(document.body, { subtree:true, childList:true, attributeFilter:['aria-current'] })
    update()
  }
})()
