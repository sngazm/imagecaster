import json, os, sys, time, requests
def run(path, out, model='scribe_v2', diarize=True, num_speakers=None, keyterms=None, multichannel=False, extra=None):
    if os.path.exists(out):
        return json.load(open(out))
    data = [('model_id', model), ('language_code', 'ja'), ('timestamps_granularity', 'word'), ('tag_audio_events', 'false')]
    if multichannel:
        data += [('use_multi_channel', 'true')]
    elif diarize:
        data += [('diarize', 'true')]
        if num_speakers: data += [('num_speakers', str(num_speakers))]
    for k in keyterms or []:
        data.append(('keyterms', k))
    for k, v in (extra or {}).items(): data.append((k, v))
    t = time.time()
    with open(path, 'rb') as f:
        r = requests.post('https://api.elevenlabs.io/v1/speech-to-text', headers={'xi-api-key': os.environ['ELEVENLABS_API_KEY']},
                       data=data, files={'file': (os.path.basename(path), f, 'audio/flac')}, timeout=1800)
    if r.status_code != 200:
        print('ERR', out, r.status_code, r.text[:800]); return None
    j = r.json(); j['_elapsed'] = time.time() - t; j['_params'] = data
    json.dump(j, open(out, 'w'), ensure_ascii=False)
    return j
if __name__ == '__main__':
    import ast
    j = run(sys.argv[1], sys.argv[2], **(ast.literal_eval(sys.argv[3]) if len(sys.argv) > 3 else {}))
    if j: print(j.get('_elapsed'), (j.get('text') or str(j.get('transcripts', ''))[:300])[:400])
