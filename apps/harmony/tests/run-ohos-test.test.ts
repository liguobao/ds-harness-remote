import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runScenarios } from '../../../scripts/test-scenarios.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const sourceScript = join(here, '..', 'scripts', 'run-ohos-test.sh')

interface ScenarioSpec {
  name: string
  output: string
  aaTestExitCode?: number
  expectedExitCode: number
  expectedStdout?: string
  expectedStderr?: string
}

const originalProfile = '{"app":{"signingConfigs":[]}}\n'
const localProfile = '{"app":{"signingConfigs":[{"name":"debug"}]}}\n'

let sandboxRoot = ''
let sandboxScript = ''
let fakeHvigorw = ''
let fakeHdc = ''
let outputFile = ''
let rcFile = ''
let profileFile = ''

function runWithStubs(
  spec: ScenarioSpec,
  options?: { deviceId?: string; targetsOutput?: string },
): { status: number; stdout: string; stderr: string } {
  writeFileSync(outputFile, spec.output, 'utf8')
  writeFileSync(rcFile, String(spec.aaTestExitCode ?? 0), 'utf8')
  const args = [sandboxScript]
  if (options?.deviceId !== undefined) {
    args.push(options.deviceId)
  } else if (!('deviceId' in (options ?? {}))) {
    args.push('fake-device-01')
  }
  try {
    const stdout = execFileSync('/bin/sh', args, {
      cwd: sandboxRoot,
      env: {
        ...process.env,
        HVIGORW: fakeHvigorw,
        HDC: fakeHdc,
        FAKE_HDC_OUTPUT_FILE: outputFile,
        FAKE_HDC_RC_FILE: rcFile,
        ...(options?.targetsOutput !== undefined
          ? { FAKE_HDC_TARGETS_OUTPUT: options.targetsOutput }
          : {}),
      },
      encoding: 'utf8',
      stdio: 'pipe',
    })
    return { status: 0, stdout, stderr: '' }
  } catch (error) {
    const err = error as { status?: number | null; stdout?: string | Buffer; stderr?: string | Buffer }
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? ''),
    }
  }
}

beforeAll(() => {
  sandboxRoot = mkdtempSync(join(tmpdir(), 'dsh-harmony-ohos-test-'))
  const scriptsDir = join(sandboxRoot, 'scripts')
  const binDir = join(sandboxRoot, 'bin')
  mkdirSync(scriptsDir, { recursive: true })
  mkdirSync(binDir, { recursive: true })

  sandboxScript = join(scriptsDir, 'run-ohos-test.sh')
  copyFileSync(sourceScript, sandboxScript)
  chmodSync(sandboxScript, 0o755)

  profileFile = join(sandboxRoot, 'build-profile.json5')
  writeFileSync(profileFile, originalProfile, 'utf8')
  writeFileSync(join(sandboxRoot, 'build-profile.local.json5'), localProfile, 'utf8')

  outputFile = join(sandboxRoot, 'hdc-output.txt')
  rcFile = join(sandboxRoot, 'hdc-rc.txt')

  fakeHvigorw = join(binDir, 'hvigorw')
  writeFileSync(
    fakeHvigorw,
    `#!/bin/sh
set -eu
mkdir -p entry/build/default/outputs/default entry/build/default/outputs/ohosTest
: > entry/build/default/outputs/default/entry-default-signed.hap
: > entry/build/default/outputs/ohosTest/entry-ohosTest-signed.hap
`,
    'utf8',
  )
  chmodSync(fakeHvigorw, 0o755)

  fakeHdc = join(binDir, 'hdc')
  writeFileSync(
    fakeHdc,
    `#!/bin/sh
set -eu
if [ "\${1:-}" = "list" ] && [ "\${2:-}" = "targets" ]; then
  if [ -n "\${FAKE_HDC_TARGETS_OUTPUT+x}" ]; then
    printf '%b' "$FAKE_HDC_TARGETS_OUTPUT"
  else
    printf 'fake-device-01\\n'
  fi
  exit 0
fi
if [ "\${1:-}" = "tconn" ]; then
  exit 0
fi
if [ "\${1:-}" = "-t" ]; then
  shift 2
fi
case "\${1:-}" in
  install)
    printf 'install bundle successfully.\\n'
    exit 0
    ;;
  shell)
    cat "$FAKE_HDC_OUTPUT_FILE"
    rc=$(cat "$FAKE_HDC_RC_FILE")
    exit "$rc"
    ;;
  *)
    exit 0
    ;;
esac
`,
    'utf8',
  )
  chmodSync(fakeHdc, 0o755)
})

afterAll(() => {
  if (sandboxRoot) {
    rmSync(sandboxRoot, { recursive: true, force: true })
  }
})

describe('apps/harmony/scripts/run-ohos-test.sh', () => {
  it('enforces non-zero test counts and explicit pass summaries', async () => {
    const scenarios: ScenarioSpec[] = [
      {
        name: '标准通过输出',
        output: [
          'OHOS_REPORT_STATUS: class=HarmonyCrypto',
          'OHOS_REPORT_STATUS_CODE: 1',
          'OHOS_REPORT_STATUS_CODE: 0',
          'OHOS_REPORT_RESULT: stream=Tests run: 7, Failure: 0, Error: 0, Pass: 7, Ignore: 0',
          'OHOS_REPORT_CODE: 0',
          'user test finished.',
          '',
        ].join('\n'),
        expectedExitCode: 0,
        expectedStdout: 'HarmonyOS ohosTest 执行通过（7/7）：fake-device-01',
      },
      {
        name: 'CRLF 输出与状态码 1/0',
        output: [
          'OHOS_REPORT_STATUS_CODE: 1',
          'OHOS_REPORT_STATUS_CODE: 0',
          'OHOS_REPORT_RESULT: stream=Tests run: 4, Failure: 0, Error: 0, Pass: 4, Ignore: 0',
          'OHOS_REPORT_CODE: 0',
          'user test finished.',
          '',
        ].join('\r\n'),
        expectedExitCode: 0,
        expectedStdout: 'HarmonyOS ohosTest 执行通过（4/4）：fake-device-01',
      },
      {
        name: '不含 Ignore 字段的通过摘要',
        output: [
          'Tests run: 3, Failure: 0, Error: 0, Pass: 3',
          'user test finished',
          '',
        ].join('\n'),
        expectedExitCode: 0,
        expectedStdout: 'HarmonyOS ohosTest 执行通过（3/3）：fake-device-01',
      },
      {
        name: '0 用例摘要与 user test finished（评审复现）',
        output: [
          'Tests run: 0, Failure: 0, Error: 0, Pass: 0, Ignore: 0',
          'user test finished',
          '',
        ].join('\n'),
        expectedExitCode: 1,
        expectedStderr: '未执行有效用例',
      },
      {
        name: '仅有 user test finished 无摘要',
        output: 'user test finished\n',
        expectedExitCode: 1,
        expectedStderr: '未检测到明确的 ohosTest 通过摘要',
      },
      {
        name: '缺少 Pass 字段',
        output: [
          'Tests run: 7, Failure: 0, Error: 0',
          'user test finished',
          '',
        ].join('\n'),
        expectedExitCode: 1,
        expectedStderr: '未检测到明确的 ohosTest 通过摘要',
      },
      {
        name: 'Tests run 非零但 Pass 为 0',
        output: [
          'Tests run: 7, Failure: 0, Error: 0, Pass: 0, Ignore: 0',
          'user test finished',
          '',
        ].join('\n'),
        expectedExitCode: 1,
        expectedStderr: '未执行有效用例',
      },
      {
        name: '存在被忽略的用例',
        output: [
          'Tests run: 7, Failure: 0, Error: 0, Pass: 6, Ignore: 1',
          'user test finished',
          '',
        ].join('\n'),
        expectedExitCode: 1,
        expectedStderr: 'Ignore',
      },
      {
        name: '存在失败用例',
        output: [
          'Tests run: 7, Failure: 1, Error: 0, Pass: 6, Ignore: 0',
          'user test finished',
          '',
        ].join('\n'),
        expectedExitCode: 1,
        expectedStderr: '存在失败或错误用例',
      },
      {
        name: '存在错误用例',
        output: [
          'Tests run: 7, Failure: 0, Error: 1, Pass: 6, Ignore: 0',
          'user test finished',
          '',
        ].join('\n'),
        expectedExitCode: 1,
        expectedStderr: '存在失败或错误用例',
      },
      {
        name: '摘要通过但 OHOS_REPORT_CODE 为 -1',
        output: [
          'Tests run: 7, Failure: 0, Error: 0, Pass: 7, Ignore: 0',
          'OHOS_REPORT_CODE: -1',
          'user test finished',
          '',
        ].join('\n'),
        expectedExitCode: 1,
        expectedStderr: '存在失败或错误用例',
      },
      {
        name: '摘要通过但 OHOS_REPORT_STATUS_CODE 为 -2',
        output: [
          'OHOS_REPORT_STATUS_CODE: -2',
          'Tests run: 7, Failure: 0, Error: 0, Pass: 7, Ignore: 0',
          'user test finished',
          '',
        ].join('\n'),
        expectedExitCode: 1,
        expectedStderr: '存在失败或错误用例',
      },
      {
        name: '有通过摘要但缺少 user test finished',
        output: 'OHOS_REPORT_RESULT: stream=Tests run: 7, Failure: 0, Error: 0, Pass: 7, Ignore: 0\n',
        expectedExitCode: 1,
        expectedStderr: 'user test finished',
      },
      {
        name: 'aa test 自身返回非零退出码',
        output: 'Tests run: 7, Failure: 0, Error: 0, Pass: 7, Ignore: 0\nuser test finished\n',
        aaTestExitCode: 2,
        expectedExitCode: 2,
        expectedStderr: 'aa test 命令返回非零退出码：2',
      },
    ]

    await runScenarios(
      scenarios.map((spec) => ({
        name: spec.name,
        run: () => {
          const result = runWithStubs(spec)
          expect(result.status).toBe(spec.expectedExitCode)
          if (spec.expectedStdout) {
            expect(result.stdout).toContain(spec.expectedStdout)
          }
          if (spec.expectedStderr) {
            expect(result.stderr).toContain(spec.expectedStderr)
          }
          expect(readFileSync(profileFile, 'utf8')).toBe(originalProfile)
        },
      })),
    )
  })

  it('rejects [Empty] target output and selects the first valid CRLF target when device id is omitted', () => {
    const passingSpec: ScenarioSpec = {
      name: 'pass',
      output: 'Tests run: 2, Failure: 0, Error: 0, Pass: 2, Ignore: 0\nuser test finished\n',
      expectedExitCode: 0,
    }

    const emptyResult = runWithStubs(passingSpec, {
      deviceId: undefined,
      targetsOutput: '[Empty]\\r\\n',
    })
    expect(emptyResult.status).toBe(1)
    expect(emptyResult.stderr).toContain('没有可用设备')
    expect(readFileSync(profileFile, 'utf8')).toBe(originalProfile)

    const autoSelected = runWithStubs(passingSpec, {
      deviceId: undefined,
      targetsOutput: '\\r\\nfake-device-02\\r\\n',
    })
    expect(autoSelected.status).toBe(0)
    expect(autoSelected.stdout).toContain('未指定设备，使用 fake-device-02')
    expect(autoSelected.stdout).toContain('HarmonyOS ohosTest 执行通过（2/2）：fake-device-02')
    expect(readFileSync(profileFile, 'utf8')).toBe(originalProfile)
  })
})
