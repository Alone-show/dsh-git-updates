import { strict as assert } from 'node:assert'
import test from 'node:test'
import { JobRunner, STEP_SEQUENCE } from '../lib/jobs.js'

/**
 * 等到任务不再处于 running / cancelling。
 * @param {JobRunner} runner 运行器。
 * @param {string} id 任务 id。
 * @returns {Promise<any>} 任务视图。
 */
async function settled(runner, id) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const job = runner.view(id)
    if (job !== undefined && job.status !== 'running' && job.status !== 'cancelling') return job
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  throw new Error('job did not settle')
}

test('a new job exposes the four steps with the first one running', () => {
  const runner = new JobRunner()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const job = runner.start('pkg', async () => { await gate; return { verified: true } })
  assert.equal(job.status, 'running')
  assert.equal(job.step, 'checking')
  assert.deepEqual(job.steps.map(step => step.step), [...STEP_SEQUENCE])
  assert.equal(job.steps[0].status, 'running')
  assert.equal(job.steps[1].status, 'pending')
  assert.equal(typeof job.steps[0].startedAt, 'string')
  assert.equal(job.elapsedMs >= 0, true)
  assert.equal(runner.active().id, job.id)
  release()
})

test('each step records its end time and duration', async () => {
  const runner = new JobRunner()
  const job = runner.start('pkg', async ({ onStep }) => {
    onStep('removing', '正在卸载 pkg')
    await new Promise(resolve => setTimeout(resolve, 5))
    onStep('installing', '正在安装 pkg')
    onStep('verifying', '正在校验')
    return { verified: true }
  })
  const done = await settled(runner, job.id)
  assert.equal(done.status, 'done')
  assert.equal(done.step, 'done')
  const [checking, removing, installing, verifying] = done.steps
  assert.equal(checking.status, 'done')
  assert.equal(removing.status, 'done')
  assert.equal(installing.status, 'done')
  assert.equal(verifying.status, 'done')
  assert.equal(typeof removing.durationMs, 'number')
  assert.equal(removing.durationMs >= 0, true)
  assert.equal(done.elapsedMs >= 0, true)
  assert.equal(done.logs.some(entry => entry.message === '正在卸载 pkg'), true)
})

test('a failed job marks the running step failed and keeps the error message', async () => {
  const runner = new JobRunner()
  const job = runner.start('pkg', async () => { throw Object.assign(new Error('安装失败'), { code: 'INSTALL_FAILED' }) })
  const failed = await settled(runner, job.id)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.step, 'failed')
  assert.equal(failed.error.code, 'INSTALL_FAILED')
  assert.equal(failed.steps[0].status, 'failed')
  assert.equal(failed.logs.at(-1).level, 'error')
})

test('a result that did not verify settles the job as failed', async () => {
  const runner = new JobRunner()
  const job = runner.start('pkg', async () => ({ verified: false, error: { code: 'VERIFY_FAILED', message: '校验未通过' } }))
  const failed = await settled(runner, job.id)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.message, '更新失败')
})

test('logs keep only the newest entries', async () => {
  const runner = new JobRunner()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const job = runner.start('pkg', async ({ log }) => {
    for (let index = 0; index < 80; index += 1) log(index % 10 === 0 ? 'warn' : 'info', `line ${index}`)
    await gate
    return { verified: true }
  })
  release()
  const done = await settled(runner, job.id)
  assert.equal(done.logs.length, 50)
  assert.equal(done.logs.at(-1).message, '更新完成')
  assert.equal(done.logs.some(entry => entry.message === 'line 79'), true)
  assert.equal(done.logs.some(entry => entry.message === 'line 0'), false)
  assert.equal(done.logs.some(entry => entry.level === 'warn'), true)
})

test('cancelling flips the job to failed once the run settles', async () => {
  const runner = new JobRunner()
  const job = runner.start('pkg', async ({ signal }) => {
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(signal.aborted, true)
    return { verified: false, error: { code: 'CANCELLED', message: '已取消' } }
  })
  assert.equal(runner.cancel(job.id) !== undefined, true)
  assert.equal(runner.view(job.id).status, 'cancelling')
  const done = await settled(runner, job.id)
  assert.equal(done.status, 'failed')
  assert.equal(done.result.error.code, 'CANCELLED')
  assert.equal(runner.cancel(job.id), undefined)
})

test('clearLogs drops finished logs and keeps a running job log', async () => {
  const runner = new JobRunner()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const running = runner.start('running', async ({ log }) => {
    log('info', 'keep me')
    await gate
    return { verified: true }
  })
  const finished = runner.start('finished', async () => ({ verified: true }))
  const done = await settled(runner, finished.id)
  assert.equal(done.logs.length > 0, true)
  assert.equal(running.logs.length > 0, true)

  assert.equal(runner.clearLogs(), 1)
  assert.equal(done.logs.length, 0)
  assert.equal(running.logs.length > 0, true)
  // 清空后任务的步骤与结果仍在，只丢日志。
  assert.equal(done.status, 'done')
  assert.equal(done.steps.length, 4)
  assert.equal(runner.clearLogs(), 0)

  release()
  await settled(runner, running.id)
})

test('the same package is refused while its job runs, other packages are allowed', async () => {
  const runner = new JobRunner()
  let release
  const gate = new Promise(resolve => { release = resolve })
  runner.start('pkg', async () => { await gate; return { verified: true } })
  assert.throws(() => runner.start('pkg', async () => ({ verified: true })), error => error.code === 'JOB_RUNNING')
  const other = runner.start('other', async () => { await gate; return { verified: true } })
  assert.equal(runner.runningCount(), 2)
  assert.deepEqual(runner.activeJobs().map(job => job.packageName).sort(), ['other', 'pkg'])
  release()
  await settled(runner, other.id)
  assert.equal(runner.runningCount(), 0)
})

test('a concurrency limit refuses extra jobs across packages', async () => {
  const runner = new JobRunner()
  let release
  const gate = new Promise(resolve => { release = resolve })
  runner.start('a', async () => { await gate; return { verified: true } })
  runner.start('b', async () => { await gate; return { verified: true } }, { maxConcurrent: 2 })
  assert.throws(
    () => runner.start('c', async () => ({ verified: true }), { maxConcurrent: 2 }),
    error => error.code === 'JOB_LIMIT',
  )
  release()
})

test('old finished jobs are dropped once the retained window is exceeded', async () => {
  const runner = new JobRunner()
  const ids = []
  for (let index = 0; index < 22; index += 1) {
    const job = runner.start(`pkg-${index}`, async () => ({ verified: true }))
    ids.push(job.id)
    await settled(runner, job.id)
  }
  assert.equal(runner.view(ids[0]), undefined)
  assert.notEqual(runner.view(ids.at(-1)), undefined)
})

test('advance moves a job through the host update steps and logs them', async () => {
  const runner = new JobRunner()
  let release
  const gate = new Promise(resolve => { release = resolve })
  const job = runner.start('pkg', async () => { await gate; return { verified: true } })
  assert.equal(runner.advance('missing', 'installing', 'x'), false)
  assert.equal(runner.advance(job.requestId, 'removing', '正在卸载原版本'), true)
  assert.equal(job.step, 'removing')
  assert.equal(job.steps[0].status, 'done')
  assert.equal(runner.advance(job.requestId, 'installing', '正在安装目标版本'), true)
  assert.equal(job.steps[1].status, 'done')
  assert.equal(job.steps[2].status, 'running')
  assert.equal(job.logs.some(entry => entry.message === '正在安装目标版本'), true)
  release()
  const done = await settled(runner, job.id)
  assert.equal(done.status, 'done')
})

test('a job can use a custom step sequence and mark itself non-host-managed', async () => {
  const runner = new JobRunner()
  const job = runner.start('self', async ({ onStep }) => {
    onStep('fetching', '正在拉取')
    onStep('updating', '正在快进')
    onStep('verifying', '正在校验')
    return { verified: true, application: 'restart-required' }
  }, { steps: ['checking', 'fetching', 'updating', 'verifying'], hostManaged: false })
  assert.equal(job.hostManaged, false)
  assert.deepEqual(job.steps.map(step => step.step), ['checking', 'fetching', 'updating', 'verifying'])
  const done = await settled(runner, job.id)
  assert.equal(done.status, 'done')
  assert.deepEqual(done.steps.map(step => step.status), ['done', 'done', 'done', 'done'])
})
