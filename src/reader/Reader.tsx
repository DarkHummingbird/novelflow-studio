import { useEffect, useRef, useState } from 'react';
import { ArrowDown, BookOpen, Copy, Download, RotateCcw, FileText, Film, Upload, Settings2 } from 'lucide-react';
import { errorText, extractText, request, streamStory } from './api';
import type { Length } from './api';
import { loadDraft, saveDraft } from './draft';
import { countWords } from '../lib/text';
import type { StoryAnalysis, StoryState } from '../lib/story-analysis';
import { MODEL_VENDORS } from '../lib/model-vendors';
import type { ModelVendor, CatalogModel } from '../lib/model-vendors';

const lengths: { id: Length; label: string; goal: number }[] = [
  { id: 'short', label: '短', goal: 4000 },
  { id: 'medium', label: '中', goal: 6000 },
  { id: 'long', label: '长', goal: 8000 },
];
const pagesPreview = import.meta.env.VITE_PAGES_PREVIEW === 'true';

type Generation = { controller: AbortController; id?: string };
type StoryContext = { analysis?: StoryAnalysis; direction?: string; state?: StoryState };
type StoryVersion = { text: string; source: string; label: string; context?: StoryContext };

export default function Reader() {
  const [vendor, setVendor] = useState<ModelVendor>('deepseek');
  const [apiKeys, setApiKeys] = useState<Record<ModelVendor, string>>({ deepseek: '', gemini: '' });
  const [model, setModel] = useState<string>(MODEL_VENDORS.deepseek.models[0].id);
  const [catalog, setCatalog] = useState<Partial<Record<ModelVendor, CatalogModel[]>>>({});
  const [modelMessage, setModelMessage] = useState('');
  const [modelBusy, setModelBusy] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [modelTested, setModelTested] = useState(false);
  const modelDialog = useRef<HTMLDialogElement>(null);
  const modelConfig = { vendor, apiKey: apiKeys[vendor].trim(), model: model.trim() };
  const models = catalog[vendor] ?? MODEL_VENDORS[vendor].models;
  const [source, setSource] = useState('');
  const [showEditor, setShowEditor] = useState(false);
  const [needsReview, setNeedsReview] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [sourceMessage, setSourceMessage] = useState('');
  const [recording, setRecording] = useState<File>();
  const [previewUrl, setPreviewUrl] = useState('');
  const [loadingText, setLoadingText] = useState(false);
  const [length, setLength] = useState<Length>('short');
  const [story, setStory] = useState('');
  const [analysis, setAnalysis] = useState<StoryAnalysis>();
  const [storyState, setStoryState] = useState<StoryState>();
  const [askAnalysis, setAskAnalysis] = useState(false);
  const [waitingAnalysis, setWaitingAnalysis] = useState(false);
  const [direction, setDirection] = useState('');
  const [versions, setVersions] = useState<StoryVersion[]>([]);
  const [versionIndex, setVersionIndex] = useState(-1);
  const [compareIndex, setCompareIndex] = useState(-1);
  const [feedback, setFeedback] = useState('');
  const [selection, setSelection] = useState('');
  const [revising, setRevising] = useState(false);
  const storyView = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [complete, setComplete] = useState(false);
  const [notice, setNotice] = useState('');
  const [draftError, setDraftError] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const output = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const videoPicker = useRef<HTMLInputElement>(null);
  const textPicker = useRef<HTMLInputElement>(null);
  const extraction = useRef<AbortController | null>(null);
  const edited = useRef(false);
  const run = useRef<Generation | null>(null);
  const chars = countWords(source);
  const inputBusy = busy || extracting || loadingText;

  useEffect(() => {
    if (modelOpen) modelDialog.current?.showModal();
  }, [modelOpen]);

  useEffect(() => {
    void loadDraft().then((draft) => {
      if (edited.current) return;
      setSource(draft.text);
      setNeedsReview(draft.needsReview);
      if (draft.text) setShowEditor(true);
    })
      .catch(() => setDraftError(true));
  }, []);

  useEffect(() => {
    if (!recording) {
      setPreviewUrl('');
      return;
    }
    const url = URL.createObjectURL(recording);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [recording]);

  function updateDraft(text: string, review = needsReview) {
    edited.current = true;
    setSource(text);
    setNeedsReview(review);
    void saveDraft({ text, needsReview: review }).catch(() => setDraftError(true));
  }

  async function importRecording(file: File) {
    if (inputBusy || extraction.current) return;
    edited.current = true;
    const controller = new AbortController();
    extraction.current = controller;
    setExtracting(true);
    setRecording(file);
    setSourceMessage('正在上传并识别录屏，请保留此页面。');
    try {
      const result = await extractText(file, '', controller.signal);
      updateDraft(result.text, true);
      setShowEditor(true);
      setSourceMessage(result.gaps
        ? `识别完成，有 ${result.gaps} 处相邻画面未可靠接上。请对照录屏补齐漏段并核对文字。`
        : '识别完成，请对照录屏核对文字和段落顺序。');
    } catch (error) {
      setSourceMessage(controller.signal.aborted ? '已取消录屏识别。' : errorText(error));
    } finally {
      extraction.current = null;
      setExtracting(false);
    }
  }

  async function importText(file: File) {
    if (inputBusy) return;
    setLoadingText(true);
    edited.current = true;
    try {
      if (!file.name.toLowerCase().endsWith('.txt') || file.size > 96_000) {
        throw new Error('只支持不超过 96 KB 的 TXT 文件。');
      }
      const bytes = await file.arrayBuffer();
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { throw new Error('请将 TXT 另存为 UTF-8 编码后再上传。'); }
      if (!text.trim()) throw new Error('TXT 文件没有可用文字。');
      updateDraft(text, false);
      setShowEditor(true);
      setRecording(undefined);
      setSourceMessage('已导入 TXT，可以核对并修改前文。');
    } catch (error) {
      setSourceMessage(error instanceof Error ? error.message : 'TXT 导入失败。');
    } finally {
      setLoadingText(false);
    }
  }

  async function modelAction(action: 'catalog' | 'test') {
    if (!modelConfig.apiKey || (action === 'test' && !modelConfig.model) || modelBusy) return;
    setModelBusy(true);
    setModelMessage(action === 'catalog' ? '正在读取可用模型…' : '正在测试连接…');
    try {
      const data = await (await request(`/user-model/${action}`, '', {
        ...modelConfig, model: modelConfig.model || MODEL_VENDORS[vendor].models[0].id,
      })).json();
      if (action === 'catalog') {
        const options = data.models as CatalogModel[];
        setCatalog((previous) => ({ ...previous, [vendor]: options }));
        if (options.length && !options.some((item) => item.id === model)) { setModel(options[0].id); setModelTested(false); }
        setModelMessage(options.length ? `已获取 ${options.length} 个可选模型。` : '没有找到可用模型，可手动填写模型 ID。');
      } else { setModelMessage('连接成功，可以开始续写。'); setModelTested(true); }
    } catch (error) { if (action === 'test') setModelTested(false); setModelMessage(errorText(error)); }
    finally { setModelBusy(false); }
  }

  async function start() {
    if (run.current || inputBusy || needsReview || !chars || chars > 8000) return;
    if (!modelConfig.apiKey || !modelConfig.model) return;
    const current: Generation = { controller: new AbortController() };
    run.current = current;
    setBusy(true);
    setComplete(false);
    setStory('');
    setAnalysis(undefined);
    setStoryState(undefined);
    setWaitingAnalysis(false);
    setDirection('');
    setNotice('');
    requestAnimationFrame(() => output.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
    let currentContext: StoryContext = {};
    try {
      await streamStory(source, length, modelConfig, current.controller.signal, askAnalysis, (event) => {
        if (event.type === 'meta') current.id = event.id;
        if (event.type === 'analysis') setAnalysis(event.analysis);
        if (event.type === 'confirm_analysis') setWaitingAnalysis(true);
        if (event.type === 'planning_direction') setNotice('正在按所选方向重新安排续写…');
        if (event.type === 'story_context') { currentContext = { ...currentContext, analysis: event.analysis, direction: event.direction }; setAnalysis(event.analysis); setDirection(event.direction); setNotice(''); }
        if (event.type === 'story_state') { currentContext = { ...currentContext, state: event.state }; setStoryState(event.state); }
        if (event.type === 'checking_ending') setNotice('正在检查主线是否已经收束，必要时会接着补写…');
        if (event.type === 'reset') {
          setStory(event.text ?? '');
          setNotice('正在根据质检结果修订当前段，已完成的内容会保留。');
        }
        if (event.type === 'delta') setStory((previous) => previous + event.text);
        if (event.type === 'done') {
          setStory(event.text);
          setVersions([...versions, { text: event.text, source, label: `版本 ${versions.length + 1} · 新生成`, context: currentContext }]); setVersionIndex(versions.length);
          setSelection(''); setFeedback(''); setCompareIndex(-1);
          setComplete(true);
          setNotice(event.completion === 'incomplete' ? `故事可能还没写完：${event.endingReason || '主线尚未收束'}。可以点击“接着写到结局”。` : event.completion === 'unknown' ? '未能确认故事是否写完，请检查后按需继续。' : event.qualityPassed ? '已检查结尾是否收束，请阅读确认。' : '结尾已检查，但部分格式或字数检查未通过，请阅读确认。');
        }
      });
    } catch (error) {
      if (current.controller.signal.aborted) setNotice('已停止生成，已调用的模型服务可能产生费用。');
      else {
        setNotice(errorText(error));

      }
    } finally {
      run.current = null;
      setBusy(false);
      setWaitingAnalysis(false);
      setCancelling(false);
    }
  }

  async function confirmStoryAnalysis() {
    const current = run.current;
    if (!current?.id || !analysis || !waitingAnalysis) return;
    try {
      await request(`/generate/${current.id}/confirm`, '', { analysis, direction });
      setWaitingAnalysis(false);
      setNotice('');
    } catch (error) { setNotice(errorText(error)); }
  }

  function captureSelection() {
    const selected = window.getSelection();
    const value = selected?.toString() ?? '';
    if (!selected?.rangeCount || !storyView.current?.contains(selected.anchorNode) || !storyView.current.contains(selected.focusNode) || !value.trim()) {
      setNotice('请先在续章正文中选中需要修改的文字。'); return;
    }
    if (story.indexOf(value) !== story.lastIndexOf(value)) {
      setNotice('选中的内容在正文中出现多次，请扩大选区以确定修改位置。'); return;
    }
    setSelection(value); setNotice('');
  }

  async function revise() {
    if (!story || !feedback.trim() || !modelConfig.apiKey || !modelConfig.model || run.current || inputBusy) return;
    const current: Generation = { controller: new AbortController() };
    const base = versions[versionIndex];
    const original = story;
    run.current = current; setBusy(true); setRevising(true); setNotice('正在根据你的意见修改，原版本会保留。');
    try {
      const data = await (await request('/revise', '', { source: base?.source ?? source, story: original, selection, feedback, model: modelConfig, context: base?.context ? { analysis: base.context.analysis, direction: base.context.direction } : undefined }, current.controller.signal)).json();
      setStory(data.text);
      setVersions([...versions, { text: data.text, source: base?.source ?? source, label: `版本 ${versions.length + 1} · ${selection ? '局部修改' : '重新生成'}`, context: base?.context ? { analysis: base.context.analysis, direction: base.context.direction } : undefined }]); setVersionIndex(versions.length);
      setSelection(''); setFeedback(''); setCompareIndex(-1); setStoryState(undefined); setComplete(true); setNotice('修改完成，原版本仍可切换查看。');
    } catch (error) { setNotice(current.controller.signal.aborted ? '已停止修改，原版本已保留；已发生的模型调用可能产生费用。' : errorText(error)); }
    finally { run.current = null; setBusy(false); setRevising(false); setCancelling(false); }
  }

  async function finishEnding() {
    const base = versions[versionIndex];
    const originalSource = base?.source ?? source;
    if (!originalSource.trim() || !story || !modelConfig.apiKey || !modelConfig.model || run.current || inputBusy) return;
    const current: Generation = { controller: new AbortController() };
    run.current = current; setBusy(true); setRevising(true); setNotice('正在接着当前续章补写结尾，原版本会保留。');
    try {
      const data = await (await request('/finish', '', { source: originalSource, story, model: modelConfig, context: base?.context }, current.controller.signal)).json();
      if (data.text !== story) {
        setStory(data.text); setVersions([...versions, { text: data.text, source: originalSource, label: `版本 ${versions.length + 1} · 补写结尾`, context: base?.context ? { analysis: base.context.analysis, direction: base.context.direction } : undefined }]);
        setVersionIndex(versions.length); setCompareIndex(-1); setSelection(''); setStoryState(undefined); setComplete(true);
      }
      setNotice(data.completion === 'complete' ? '已补写并检查结尾，请阅读确认。' : data.completion === 'incomplete'
        ? `已保留当前内容，故事可能仍未写完：${data.reason || '主线尚未收束'}。` : '已保留内容，但暂时无法确认结尾是否完整。');
    } catch (error) { setNotice(current.controller.signal.aborted ? '已停止补写，原版本已保留；模型调用可能产生费用。' : errorText(error)); }
    finally { run.current = null; setBusy(false); setRevising(false); setCancelling(false); }
  }

  async function cancel() {
    const current = run.current;
    if (!current || cancelling) return;
    setCancelling(true);
    try {
      if (current.id) await request(`/generate/${current.id}/cancel`, '', {});
      else current.controller.abort();
    } catch {
      current.controller.abort();
    }
  }

  function download() {
    const link = document.createElement('a');
    const url = URL.createObjectURL(new Blob([story], { type: 'text/plain;charset=utf-8' }));
    link.href = url;
    link.download = '续章工坊.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <main className="reader">
      <header className="reader-header">
        <span className="reader-brand"><BookOpen aria-hidden="true" size={21} /> 续章工坊</span>
        <button type="button" className="model-settings-trigger" disabled={inputBusy || pagesPreview} onClick={() => setModelOpen(true)}>
          <Settings2 aria-hidden="true" size={16} /> 模型设置
          <span className="model-settings-status" data-ready={modelTested}>{pagesPreview ? '预览' : modelTested ? '已连接' : modelConfig.apiKey && modelConfig.model ? '已填写' : '未设置'}</span>
        </button>
      </header>

      {pagesPreview && <aside className="pages-preview" aria-label="产品预览说明">
        <strong>产品页面预览</strong>
        <p>这个页面用于浏览产品界面。录屏识别、模型连接和续写需要后端服务，当前预览暂不可用。</p>
        <a href="https://github.com/DarkHummingbird/novelflow-studio#本地运行">查看项目与本地运行方式 ↗</a>
      </aside>}
      <section className="reader-input" aria-labelledby="reader-title">
        <h1 id="reader-title">从小说录屏续写</h1>
        <div className="recording-panel">
          <div className="recording-icon"><Film aria-hidden="true" size={25} /></div>
          <div className="recording-body">
            <h2>上传小说录屏</h2>
            <p>录下正文，从上往下慢慢滚动，让相邻画面保留几行相同文字。</p>
            <span>MP4、MOV 或 M4V · 最长 3 分钟 · 最大 100 MB</span>
          </div>
          <input type="file" ref={videoPicker} hidden aria-label="小说录屏"
            accept=".mp4,.mov,.m4v,video/mp4,video/quicktime,video/x-m4v" onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void importRecording(file);
            }} />
          <button className="recording-button" disabled={inputBusy || pagesPreview} onClick={() => videoPicker.current?.click()}>
            <Upload aria-hidden="true" size={17} />{extracting ? '正在识别…' : '选择录屏'}
          </button>
          {extracting && <button className="reader-link" onClick={() => extraction.current?.abort()}>取消识别</button>}
          {recording && <span className="recording-name">{recording.name}</span>}
        </div>
        {sourceMessage && <p className="reader-notice" role="status">{sourceMessage}</p>}
        {previewUrl && !extracting && <details className="recording-preview">
          <summary>对照原录屏</summary>
          <video controls preload="none" src={previewUrl} />
        </details>}
        <div className="text-alternative">
          <span>没有录屏？</span>
          <button className="reader-link" disabled={inputBusy} onClick={() => {
            setShowEditor(true);
            requestAnimationFrame(() => input.current?.focus());
          }}><FileText aria-hidden="true" size={16} /> 粘贴文本</button>
          <input type="file" ref={textPicker} hidden aria-label="TXT 文件" accept=".txt,text/plain" onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void importText(file);
          }} />
          <button className="reader-link" disabled={inputBusy} onClick={() => textPicker.current?.click()}>上传 TXT</button>
        </div>
        {showEditor && <div className="source-editor">
          <label htmlFor="reader-source">{needsReview ? '核对识别出的前文' : '小说前文'}</label>
          <textarea id="reader-source" ref={input} value={source} disabled={inputBusy}
            onChange={(event) => updateDraft(event.target.value)}
            placeholder="粘贴希望接着写的小说前文。" rows={8} />
          <div className="reader-count" data-over={chars > 8000}>{draftError && '本地草稿不可用 · '}{chars.toLocaleString()} / 8,000 字</div>
          {needsReview && <button className="reader-secondary" disabled={inputBusy || !chars || chars > 8000} onClick={() => {
            updateDraft(source, false);
            setSourceMessage('前文已确认，可以开始续写。');
          }}>确认前文</button>}
        </div>}
        <fieldset disabled={inputBusy || needsReview}>
          <legend>续写长度</legend>
          <div className="reader-lengths">
            {lengths.map((item) => (
              <label key={item.id} className={length === item.id ? 'selected' : ''}>
                <input type="radio" name="reader-length" value={item.id} checked={length === item.id}
                  onChange={() => setLength(item.id)} />
                <strong>{item.label}</strong><span>约 {item.goal.toLocaleString()} 字</span>
              </label>
            ))}
          </div>
        </fieldset>
        <label className="analysis-toggle"><input type="checkbox" checked={askAnalysis} disabled={inputBusy} onChange={(event) => setAskAnalysis(event.target.checked)} /> 生成前确认前文分析和续写方向（默认自动继续）</label>
        {!pagesPreview && !modelConfig.apiKey && <p className="model-inline-hint">开始前请先 <button type="button" className="reader-link" onClick={() => setModelOpen(true)}>设置模型与 API Key</button></p>}
        <button className="reader-primary" disabled={pagesPreview || inputBusy || needsReview || modelBusy || !modelConfig.apiKey || !modelConfig.model || !chars || chars > 8000} onClick={() => void start()}>
          {busy ? (waitingAnalysis ? '等待确认分析…' : analysis ? '正在续写…' : '正在分析…') : '开始续写'} <ArrowDown aria-hidden="true" size={17} />
        </button>
      </section>

      <section ref={output} className="reader-output" aria-labelledby="reader-output-title">
        <div className="reader-output-header">
          <h2 id="reader-output-title">续章</h2>
          {busy && <button className="reader-link" disabled={cancelling} onClick={() => void cancel()}>{revising ? '停止修改' : '停止生成'}</button>}
        </div>
        <p className="reader-disclosure">由 AI 生成，仅供参考</p>
        {notice && <p className="reader-notice" role="status">{notice}</p>}
        {analysis && <details className="story-analysis" open>
          <summary>前文分析</summary>
          <dl>
            <div><dt>主线剧情</dt><dd>{analysis.mainPlot}</dd></div>
            <div><dt>主要人物</dt><dd>{analysis.characters.length ? <ul>
              {analysis.characters.map((person, index) => (
                <li key={`${person.name}-${index}`}><strong>{person.name}</strong>{person.role && ` · ${person.role}`}
                  {person.state && `。 ${person.state}`}
                  {person.goal && <div>目标：{person.goal}</div>}{person.boundaries && <div>行为边界：{person.boundaries}</div>}
                  {person.known && <div>已知：{person.known}</div>}{person.unknown && <div>未知：{person.unknown}</div>}</li>
              ))}
            </ul> : '片段中未识别到明确的人物姓名或称呼。'}</dd></div>
            <div><dt>当前矛盾或待解事项</dt><dd>{analysis.conflict || '片段中没有明确的矛盾或阻碍。'}
              {analysis.openThreads.length > 0 && <ul>{analysis.openThreads.map((item, index) => <li key={index}>{item}</li>)}</ul>}
            </dd></div>
            <div><dt>录屏停在这里</dt><dd>{analysis.currentScene}</dd></div>
            {Boolean(analysis.confirmedFacts?.length) && <div><dt>已确认事实</dt><dd><ul>{analysis.confirmedFacts?.map((item, i) => <li key={i}>{item}</li>)}</ul></dd></div>}
            {Boolean(analysis.uncertainties?.length) && <div><dt>尚未证实</dt><dd><ul>{analysis.uncertainties?.map((item, i) => <li key={i}>{item}</li>)}</ul></dd></div>}
            {analysis.styleDetails && <div><dt>叙事风格</dt><dd>{analysis.styleDetails}</dd></div>}
          </dl>
          <details>
            <summary>续写安排</summary>
            <ol>{analysis.partPlan.map((task, index) => <li key={index}>{task}</li>)}</ol>
          </details>
        </details>}
        {storyState && <details className="story-analysis"><summary>续章故事状态</summary><dl>
          {Boolean(storyState.characterStates.length) && <div><dt>人物状态</dt><dd><ul>{storyState.characterStates.map((item, i) => <li key={i}>{item}</li>)}</ul></dd></div>}
          {Boolean(storyState.confirmedFacts.length) && <div><dt>已确认事实</dt><dd><ul>{storyState.confirmedFacts.map((item, i) => <li key={i}>{item}</li>)}</ul></dd></div>}
          {Boolean(storyState.openThreads.length) && <div><dt>尚未解决</dt><dd><ul>{storyState.openThreads.map((item, i) => <li key={i}>{item}</li>)}</ul></dd></div>}
          {Boolean(storyState.resolvedThreads.length) && <div><dt>已解决</dt><dd><ul>{storyState.resolvedThreads.map((item, i) => <li key={i}>{item}</li>)}</ul></dd></div>}
          {Boolean(storyState.uncertainties.length) && <div><dt>未证实或待核对</dt><dd><ul>{storyState.uncertainties.map((item, i) => <li key={i}>{item}</li>)}</ul></dd></div>}
          {storyState.currentScene && <div><dt>当前场景</dt><dd>{storyState.currentScene}</dd></div>}
          {Boolean(storyState.pendingExcerpts.length) && <div><dt>状态提示</dt><dd>部分段落的状态提取未完成，后续会带上原文供模型参考。</dd></div>}
        </dl></details>}
        {waitingAnalysis && analysis && <section className="analysis-confirm" aria-label="确认前文分析">
          <h3>确认分析与续写方向</h3><p>可修改分析中的关键内容，再选择一个方向或自己填写。单次生成最多等待 15 分钟，请及时确认。</p>
          <label>主线剧情<textarea value={analysis.mainPlot} onChange={(event) => setAnalysis({ ...analysis, mainPlot: event.target.value })} rows={2} /></label>
          <label>当前矛盾<textarea value={analysis.conflict} onChange={(event) => setAnalysis({ ...analysis, conflict: event.target.value })} rows={2} /></label>
          <label>当前场景<textarea value={analysis.currentScene} onChange={(event) => setAnalysis({ ...analysis, currentScene: event.target.value })} rows={2} /></label>
          <fieldset><legend>希望故事怎样发展？</legend>
            <label className="direction-option"><input type="radio" name="direction" checked={!direction} onChange={() => setDirection('')} /> 由模型按前文自然续写</label>
            {(analysis.directions ?? []).map((option) => <label className="direction-option" key={option}><input type="radio" name="direction" checked={direction === option} onChange={() => setDirection(option)} /> {option}</label>)}
          </fieldset>
          <label>自定义方向<textarea value={direction} maxLength={1000} onChange={(event) => setDirection(event.target.value)} placeholder="也可以输入自己的想法，例如：女主不轻易原谅，先查清母亲的事。" rows={2} /></label>
          <button type="button" className="reader-secondary" onClick={() => void confirmStoryAnalysis()}>确认并开始续写</button>
        </section>}
        {versions.length > 1 && <div className="version-controls"><label>查看版本 <select value={versionIndex} disabled={busy} onChange={(event) => { const index = Number(event.target.value); setVersionIndex(index); setStory(versions[index].text); setAnalysis(versions[index].context?.analysis); setStoryState(versions[index].context?.state); setDirection(versions[index].context?.direction ?? ''); setSelection(''); setCompareIndex(-1); setComplete(true); }}>{versions.map((version, index) => <option key={index} value={index}>{version.label}</option>)}</select></label>
          <label>对比版本 <select value={compareIndex} disabled={busy} onChange={(event) => setCompareIndex(Number(event.target.value))}><option value={-1}>不对比</option>{versions.map((version, index) => index !== versionIndex && <option key={index} value={index}>{version.label}</option>)}</select></label></div>}
        {!busy && versions[versionIndex] && story !== versions[versionIndex].text && <button className="reader-link" onClick={() => { setStory(versions[versionIndex].text); setComplete(true); setSelection(''); }}>恢复上一份完整版本</button>}
        {story && <div className={compareIndex >= 0 ? 'story-comparison' : ''}><div ref={storyView} className="reader-story">{story}</div>{compareIndex >= 0 && versions[compareIndex] && <div className="reader-story comparison-story"><strong>{versions[compareIndex].label}</strong>{'\n\n'}{versions[compareIndex].text}</div>}</div>}
        {!story && <p className="reader-placeholder">{busy ? (analysis ? '正在续写…' : '正在分析前文剧情和人物…') : '续写正文会显示在这里。'}</p>}
        {story && !busy && <div className="ending-actions"><button type="button" className="reader-secondary" disabled={!modelConfig.apiKey || !modelConfig.model} onClick={() => void finishEnding()}>接着写到结局</button><span>保留现有内容，新增结尾；可能产生模型费用。</span></div>}
        {story && !busy && <section className="revision-panel"><h3>提出修改意见</h3><p>默认重新生成整篇；如只修改一部分，先在上方正文中选中文字。</p>
          <div className="reader-actions"><button type="button" onClick={captureSelection}>使用选中的文字</button>{selection && <button type="button" onClick={() => setSelection('')}>取消选区，改为整篇</button>}</div>
          {selection && <p className="selection-preview">修改范围：{selection.length > 120 ? selection.slice(0, 120) + '…' : selection}</p>}
          <label htmlFor="revision-feedback">修改建议</label><textarea id="revision-feedback" value={feedback} maxLength={1000} onChange={(event) => setFeedback(event.target.value)} rows={3} placeholder="例如：女主不要轻易原谅，先写清母亲去世当晚的事。" />
          <button type="button" className="reader-secondary" disabled={!feedback.trim() || !modelConfig.apiKey || !modelConfig.model} onClick={() => void revise()}>{selection ? '修改选中内容' : '按意见重新生成整篇'}</button>
          <p className="reader-disclosure">修改会调用你自己的模型账户；版本仅在当前页面保留，请及时下载。</p>
        </section>}
        {story && !busy && <div className="reader-actions">
          <button onClick={download}><Download size={16} aria-hidden="true" /> 下载 TXT</button>
          <button onClick={() => void navigator.clipboard.writeText(story).then(() => setNotice('已复制正文。'))
            .catch(() => setNotice('复制失败，可以下载 TXT。'))}><Copy size={16} aria-hidden="true" /> 复制</button>
          <button onClick={() => {
            updateDraft('', false); setStory(''); setAnalysis(undefined); setStoryState(undefined); setComplete(false); setNotice(''); setVersions([]); setVersionIndex(-1); setCompareIndex(-1); setFeedback(''); setSelection('');
            setSourceMessage(''); setRecording(undefined); setShowEditor(false);
          }}><RotateCcw size={16} aria-hidden="true" /> 换一篇</button>
        </div>}
        {story && !busy && !complete && <p className="reader-disclosure">当前显示已收到的正文片段。</p>}
      </section>

      {modelOpen && <dialog className="model-dialog" ref={modelDialog} aria-labelledby="model-title" onClose={() => setModelOpen(false)}>
          <div className="model-dialog-heading"><div><h2 id="model-title">模型设置</h2>
            <p>连接自己的模型账户，费用由模型服务商收取。</p></div><button className="reader-link" type="button" onClick={() => modelDialog.current?.close()}>关闭</button></div>
          <fieldset disabled={inputBusy || modelBusy} className="model-fields">
            <label>模型服务<select value={vendor} onChange={(event) => {
              const next = event.target.value as ModelVendor;
              setVendor(next); setModel((catalog[next] ?? MODEL_VENDORS[next].models)[0]?.id ?? ''); setModelMessage(''); setModelTested(false);
            }}><option value="deepseek">DeepSeek</option><option value="gemini">Gemini</option></select></label>
            <label>API Key<input type="password" autoComplete="off" spellCheck={false} value={apiKeys[vendor]}
              onChange={(event) => { setApiKeys((previous) => ({ ...previous, [vendor]: event.target.value })); setModelMessage(''); setModelTested(false); }}
              placeholder={`粘贴 ${MODEL_VENDORS[vendor].label} API Key`} /></label>
            <label>选择模型<select value={models.some((item) => item.id === model) ? model : '__custom__'} onChange={(event) => {
              setModel(event.target.value === '__custom__' ? '' : event.target.value); setModelMessage(''); setModelTested(false);
            }}>
              {models.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
              <option value="__custom__">手动填写模型 ID</option>
            </select></label>
            {!models.some((item) => item.id === model) && <label>模型 ID<input value={model} onChange={(event) => { setModel(event.target.value); setModelTested(false); setModelMessage(''); }} placeholder={vendor === 'deepseek' ? '例如 deepseek-chat' : '例如 gemini-2.5-flash'} /></label>}
          </fieldset>
          <div className="model-panel-actions">
            <button className="reader-secondary" disabled={inputBusy || modelBusy || !modelConfig.apiKey} onClick={() => void modelAction('catalog')}>查看可用模型</button>
            <button className="reader-secondary" disabled={inputBusy || modelBusy || !modelConfig.apiKey || !modelConfig.model} onClick={() => void modelAction('test')}>测试连接</button>
            <a href={MODEL_VENDORS[vendor].keyUrl} target="_blank" rel="noopener noreferrer">获取 API Key ↗</a>
          </div>
          <p className="model-help">密钥仅保留在当前页面，刷新后需重新填写；请求会经本站服务器转发至所选模型服务商。测试连接和生成都会使用你的模型额度。</p>
          {modelMessage && <p className="reader-notice" role="status">{modelMessage}</p>}
          <div className="model-dialog-footer"><button type="button" className="recording-button" onClick={() => modelDialog.current?.close()}>完成</button></div>
        </dialog>}
    </main>
  );
}
