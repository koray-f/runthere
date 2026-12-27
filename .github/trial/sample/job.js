// node job.js <mark> <seconds> <exit code>: a job of the trial. It starts a process of its own, as test runners do.
const { spawn } = require('node:child_process')
const fs = require('node:fs')

const [mark, seconds, code] = process.argv.slice(2)

function packageText() {
  try {
    return `ms:${require('ms')(172800000)}`
  } catch {
    return 'none'
  }
}
const say = (word) => console.log(`${word} ${mark} at=${Date.now()} text=${fs.readFileSync('text.txt', 'utf8').trim()} package=${packageText()}`)

spawn(process.execPath, ['wait.js', mark], { stdio: 'ignore' }).unref()
say('JOB-START')
setTimeout(() => {
  say('JOB-END')
  process.exit(Number(code))
}, Number(seconds) * 1000)
