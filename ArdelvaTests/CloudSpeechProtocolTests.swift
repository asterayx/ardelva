import XCTest
@testable import Ardelva

final class CloudSpeechProtocolTests: XCTestCase {
    func testWavHeaderAndPcmConversion() {
        let pcm = SpeechWavEncoder.pcm16Data(from: [0.0, 0.5, -0.5, 1.0, -1.0])
        XCTAssertEqual(pcm.count, 10)
        let wav = SpeechWavEncoder.encodePCM16(pcm, sampleRate: 16000, channels: 1)
        XCTAssertEqual(wav.count, 54)
        XCTAssertEqual(String(data: wav.prefix(4), encoding: .ascii), "RIFF")
        XCTAssertEqual(String(data: wav[8..<12], encoding: .ascii), "WAVE")
        XCTAssertEqual(String(data: wav[12..<16], encoding: .ascii), "fmt ")
        XCTAssertEqual(String(data: wav[36..<40], encoding: .ascii), "data")
        // dataSize = 10 at offset 40 (LE32)
        XCTAssertEqual(wav[40], 10)
        XCTAssertEqual(wav[41], 0)
        // RMS of full-scale square wave (+1, -1) ≈ 32767
        let fullScale = SpeechWavEncoder.pcm16Data(from: [1.0, -1.0, 1.0, -1.0])
        XCTAssertGreaterThan(SpeechWavEncoder.pcm16RMS(fullScale), 32700)
    }

    func testPreRollBufferMaintainsEvenBoundary() {
        var buf = SpeechPreRollBuffer(maxBytes: 10)
        buf.append(Data([1, 2, 3, 4, 5, 6]))
        buf.append(Data([7, 8, 9, 10, 11, 12]))
        let drained = buf.drain()
        XCTAssertEqual(drained.count, 10)
        XCTAssertEqual(Array(drained), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
        XCTAssertTrue(buf.drain().isEmpty)
    }

    func testServerEventParsing() {
        XCTAssertEqual(
            SpeechStreamServerEvent.parse(#"{"type":"ready","chunkMs":2000,"mode":"preview"}"#),
            .ready(chunkMs: 2000, mode: "preview")
        )
        XCTAssertEqual(
            SpeechStreamServerEvent.parse(#"{"type":"partial","sentence":2,"text":"你好世界","stable":"你好"}"#),
            .partial(sentence: 2, text: "你好世界", stable: "你好")
        )
        XCTAssertEqual(
            SpeechStreamServerEvent.parse(#"{"type":"unavailable","reason":"timeout","transient":true}"#),
            .unavailable(reason: "timeout", transient: true, disabled: false)
        )
        XCTAssertEqual(
            SpeechStreamServerEvent.parse(#"{"type":"unavailable","reason":"disabled","disabled":true}"#),
            .unavailable(reason: "disabled", transient: false, disabled: true)
        )
        XCTAssertEqual(
            SpeechStreamServerEvent.parse(#"{"type":"done","text":"最终结果"}"#),
            .done(text: "最终结果")
        )
        XCTAssertNil(SpeechStreamServerEvent.parse("not-json"))
    }

    func testTranscriptStateMultiSentenceAndGhostSuppression() {
        var state = SpeechStreamTranscriptState(maxCommittedChars: 12)
        XCTAssertNil(state.applyPartial(sentence: 0, text: "第一句"))
        XCTAssertEqual(state.live, "第一句")
        XCTAssertEqual(state.committed, "")

        // 推进到第 1 句，自动将第 0 句定稿
        XCTAssertEqual(state.applyPartial(sentence: 1, text: "第二句正在说"), "第一句")
        XCTAssertEqual(state.committed, "第一句")
        XCTAssertEqual(state.live, "第二句正在说")

        // 乱序迟到的第 0 句必须被忽略
        XCTAssertNil(state.applyPartial(sentence: 0, text: "旧版第一句"))
        XCTAssertEqual(state.live, "第二句正在说")

        // 主动推进句号后，迟到的第 1 句也不会重现
        state.advanceSentence(to: 2)
        XCTAssertEqual(state.live, "")
        XCTAssertNil(state.applyPartial(sentence: 1, text: "第二句迟到包"))
        XCTAssertEqual(state.live, "")

        // 新句正常接收且 maxCommittedChars 滚动截断生效
        XCTAssertNil(state.applyPartial(sentence: 2, text: "第三句非常长的一段字幕"))
        _ = state.commitSegment()
        XCTAssertLessThanOrEqual(state.committed.count, 12)
    }

    func testTextJoinAndContextHeaderEncoding() {
        XCTAssertEqual(SpeechTextJoin.join("Hello", "world"), "Hello world")
        XCTAssertEqual(SpeechTextJoin.join("你好", "世界"), "你好世界")
        let encoded = SpeechTextJoin.encodedContextHeader("上一段\n测试 Ardelva")
        XCTAssertNotNil(encoded)
        XCTAssertEqual(encoded?.removingPercentEncoding, "上一段 测试 Ardelva")
        XCTAssertNil(SpeechTextJoin.encodedContextHeader("   \n\t "))
    }

    func testVoiceEchoFilterHandlesHomophoneErrors() {
        let ttsSpoken = "今天北京天气晴朗，最高气温二十二度。"
        // 精确子串 → 回声
        XCTAssertTrue(VoiceEchoFilter.isEcho("北京天气晴朗", spoken: ttsSpoken))
        // 云端 ASR 1 字同音误差（晴→情 / 气→起）仍应识别为回声，避免误打断
        XCTAssertTrue(VoiceEchoFilter.isEcho("今天北京天起晴朗最高气温", spoken: ttsSpoken))
        // 真正的用户插话不应被当成回声
        XCTAssertFalse(VoiceEchoFilter.isEcho("停一下帮我查上海天气", spoken: ttsSpoken))
        // 剥离开头残留回声后保留用户后半句
        let stripped = VoiceEchoFilter.stripLeadingEcho("今天北京天气晴朗，帮我查明天的", echoPrefix: "今天北京天气晴朗")
        XCTAssertEqual(stripped, "帮我查明天的")
    }

    func testVoiceEndpointingAdaptiveDelays() {
        // 句末标点：快速交接
        XCTAssertEqual(VoiceEndpointing.delayMs(for: "帮我查一下明天的天气。", isFinal: false), 450)
        XCTAssertEqual(VoiceEndpointing.delayMs(for: "帮我查一下明天的天气？", isFinal: true), 200)
        // 思考停顿/连词/逗号：耐心等待 1600 ms
        XCTAssertEqual(VoiceEndpointing.delayMs(for: "帮我查一下，", isFinal: false), 1600)
        XCTAssertEqual(VoiceEndpointing.delayMs(for: "我觉得这个方案然后", isFinal: false), 1600)
        XCTAssertEqual(VoiceEndpointing.delayMs(for: "Let me check because", isFinal: false), 1600)
        // 普通无标点短句：平衡等待
        XCTAssertEqual(VoiceEndpointing.delayMs(for: "帮我查下天气", isFinal: false), 900)
        XCTAssertEqual(VoiceEndpointing.delayMs(for: "帮我查下天气", isFinal: true), 500)
    }

    func testSpeechRevisionGuardProtectsNumbersAndLength() {
        // 正常补标点、去语气词：接受
        XCTAssertEqual(
            SpeechRevisionGuard.faithfulRevision(raw: "嗯 帮我查一下明天下午三点的日程", revised: "帮我查一下明天下午三点的日程。"),
            "帮我查一下明天下午三点的日程。"
        )
        // 篡改阿拉伯数字（3.5 -> 35）：拒绝，保留原话
        XCTAssertEqual(
            SpeechRevisionGuard.faithfulRevision(raw: "预算控制在 3.5 万以内", revised: "预算控制在 35 万以内。"),
            "预算控制在 3.5 万以内"
        )
        // 篡改中文数词（周二 -> 周三）且无改口词：拒绝
        XCTAssertEqual(
            SpeechRevisionGuard.faithfulRevision(raw: "会议定在周二上午", revised: "会议定在周三上午。"),
            "会议定在周二上午"
        )
        // 明确改口（周二不对周四 -> 周四）：允许
        XCTAssertEqual(
            SpeechRevisionGuard.faithfulRevision(raw: "会议定在周二不对周四上午", revised: "会议定在周四上午。"),
            "会议定在周四上午。"
        )
        // 擅自大幅续写：拒绝
        XCTAssertEqual(
            SpeechRevisionGuard.faithfulRevision(
                raw: "帮我整理一下今天开会的重点",
                revised: "帮我整理一下今天开会的重点，并顺便给所有参会同事发一封详细的会议纪要邮件以及后续行动清单。"
            ),
            "帮我整理一下今天开会的重点"
        )
    }

    func testWavExtractPCM16RoundTripAndExtraChunks() {
        let pcm = SpeechWavEncoder.pcm16Data(from: [0.0, 0.25, -0.5, 0.75])
        let wav = SpeechWavEncoder.encodePCM16(pcm, sampleRate: 16000, channels: 1)
        let extracted = SpeechWavEncoder.extractPCM16(fromWav: wav)
        XCTAssertEqual(extracted?.pcm, pcm)
        XCTAssertEqual(extracted?.sampleRate, 16000)
        XCTAssertEqual(extracted?.channels, 1)

        // 插入一个奇数长度的 JUNK 扩展块，验证能跳过并按 2 字节对齐读取 data
        var custom = Data(wav.prefix(36))
        custom.append(contentsOf: [0x4A, 0x55, 0x4E, 0x4B]) // "JUNK"
        custom.append(contentsOf: [0x03, 0x00, 0x00, 0x00]) // size = 3 (odd)
        custom.append(contentsOf: [0x01, 0x02, 0x03, 0x00]) // 3 bytes + 1 pad
        custom.append(wav.dropFirst(36))
        let extractedWithJunk = SpeechWavEncoder.extractPCM16(fromWav: custom)
        XCTAssertEqual(extractedWithJunk?.pcm, pcm)

        // 非 WAV 数据返回 nil
        XCTAssertNil(SpeechWavEncoder.extractPCM16(fromWav: Data("not a wav".utf8)))
    }

    func testOpusProtocolAndPacketFramer() {
        XCTAssertEqual(SpeechStreamClientMessage.opus(skip: 104), #"{"type":"opus","skip":104}"#)
        XCTAssertEqual(SpeechStreamClientMessage.opus(skip: -5), #"{"type":"opus","skip":0}"#)
        XCTAssertEqual(SpeechStreamClientMessage.opus(skip: 999), #"{"type":"opus","skip":320}"#)
        XCTAssertEqual(
            SpeechStreamServerEvent.parse(#"{"type":"ready","chunkMs":2000,"mode":"preview","opus":true}"#),
            .ready(chunkMs: 2000, mode: "preview", opus: true)
        )

        var framer = SpeechOpusPacketFramer(initialSkip: 104)
        // 喂入 6 个 20 ms 包（共 1920 样本），首帧 5 包应扣除 104 预读样本 -> 1496 样本
        framer.addInputSamples(1920)
        for i in 0..<4 {
            XCTAssertNil(framer.appendPacket(Data([UInt8(i), 0xAA, 0xBB])))
        }
        let frame1 = framer.appendPacket(Data([0x04, 0xCC]))
        XCTAssertNotNil(frame1)
        if let f = frame1 {
            let count = (Int(f[0]) << 8) | Int(f[1])
            XCTAssertEqual(count, 5 * 320 - 104)
            let p0Len = (Int(f[2]) << 8) | Int(f[3])
            XCTAssertEqual(p0Len, 3)
        }
        XCTAssertEqual(framer.sentSamples, 1496)

        // 再收 2 包并 flush：剩余有效样本为 1920 - 1496 = 424（<= 2 * 320 = 640）
        XCTAssertNil(framer.appendPacket(Data([0x10, 0x20])))
        XCTAssertNil(framer.appendPacket(Data([0x30, 0x40])))
        let frame2 = framer.flush()
        XCTAssertNotNil(frame2)
        if let f = frame2 {
            let count = (Int(f[0]) << 8) | Int(f[1])
            XCTAssertEqual(count, 424)
        }
        XCTAssertEqual(framer.sentSamples, 1920)

        framer.reset()
        XCTAssertEqual(framer.inputSamples, 0)
        XCTAssertEqual(framer.sentSamples, 0)
    }

    func testSpeechLevelMeterSmoothing() {
        var meter = SpeechLevelMeter()
        XCTAssertEqual(meter.update(rms: 100), 0)
        let rising = meter.update(rms: 4420)
        XCTAssertGreaterThan(rising, 0.5)
        let peak = meter.update(rms: 4420)
        XCTAssertGreaterThan(peak, rising)
        let decaying = meter.update(rms: 0)
        XCTAssertLessThan(decaying, peak)
        XCTAssertGreaterThan(decaying, 0)
        meter.reset()
        XCTAssertEqual(meter.level, 0)
    }
}

