"""Import complete recorded Responses calls from Inspect .eval logs into normal Metri.

No provider calls occur in inspect, convert, or verify. Serving uses Metri's
ordinary approval-gated UI. Source files are copied unchanged into the bundle.
"""
from __future__ import annotations
import argparse
import copy
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
import zipfile

HERE = Path(__file__).resolve().parent
FORMAT = 'metri-eval-import-v1'


class ImportProblem(ValueError):
    pass


def digest(value):
    data = value if isinstance(value, bytes) else json.dumps(value, sort_keys=True, ensure_ascii=False).encode()
    return hashlib.sha256(data).hexdigest()


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def hydrate(value, attachments, resolving=()):
    if isinstance(value, str) and value.startswith('attachment://'):
        key = value[len('attachment://'):]
        if key not in attachments or key in resolving:
            raise ImportProblem('Missing or cyclic native attachment reference')
        return hydrate(attachments[key], attachments, resolving + (key,))
    if isinstance(value, list):
        return [hydrate(v, attachments, resolving) for v in value]
    if isinstance(value, dict):
        return {k: hydrate(v, attachments, resolving) for k, v in value.items()}
    return value


def read_source(path):
    path = Path(path).resolve()
    try:
        raw = path.read_bytes()
        if zipfile.is_zipfile(path):
            with zipfile.ZipFile(path) as archive:
                names = archive.namelist()
                if len(names) != len(set(names)):
                    raise ImportProblem('Duplicate ZIP members')
                header = json.loads(archive.read('header.json')) if 'header.json' in names else {}
                samples = [(n, json.loads(archive.read(n))) for n in sorted(names)
                           if n.startswith('samples/') and n.endswith('.json')]
        else:
            log = json.loads(raw)
            header = log
            samples = [(str(i), sample) for i, sample in enumerate(log.get('samples') or [])]
        if not samples:
            raise ImportProblem('No completed sample records; this may be a header-only or unfinished log')
        return {'path': str(path), 'sha256': digest(raw), 'status': header.get('status', 'unknown'), 'samples': samples}
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as exc:
        if isinstance(exc, ImportProblem):
            raise
        # Native validation exceptions can contain the entire private transcript.
        raise ImportProblem(f'Cannot decode {path.name}: {type(exc).__name__}') from None


def normalize_call(event):
    call = event.get('call') or {}
    request, response = call.get('request'), call.get('response')
    if not isinstance(request, dict) or not isinstance(response, dict):
        raise ImportProblem('No complete native request/response object; no synthetic substitute is made')
    if not isinstance(request.get('input'), list) or not isinstance(response.get('output'), list):
        raise ImportProblem('Not a complete Responses API call (Chat Completions, reference-compressed, or missing wire data)')
    if not isinstance(request.get('model'), str) or not request['model']:
        raise ImportProblem('Missing request model')
    provider = str(event.get('model', '')).partition('/')[0]
    if provider not in ('openai', 'openrouter'):
        raise ImportProblem('Native provider is not identified as openai/openrouter; cannot configure faithful original-model replay')
    if not all(isinstance(x, dict) for x in request['input'] + response['output']):
        raise ImportProblem('Unsupported input/output item shape')
    if response.get('error'):
        raise ImportProblem('Provider returned an error, not a completed response')
    request = copy.deepcopy(request)
    amendments = []
    for key in ('previous_response_id', 'conversation'):
        if request.get(key) is not None:
            raise ImportProblem('Hidden conversation chaining cannot be reconstructed from this call')
        if key in request:
            del request[key]
            amendments.append({'field': key, 'action': 'omit_null_chaining_field'})
    if request.get('stream'):
        raise ImportProblem('Streaming request needs a supported aggregate wire record; not rewritten automatically')
    for key in ('extra_headers', 'extra_query'):
        if key in request:
            if key == 'extra_query' and request[key]:
                raise ImportProblem('Nonempty SDK extra_query is not represented by the normal Metri transport')
            del request[key]
            amendments.append({'field': key, 'action': 'omit_sdk_transport_field'})
    extra = request.pop('extra_body', None)
    if extra is not None:
        if not isinstance(extra, dict):
            raise ImportProblem('SDK extra_body is not an object')
        for key, value in extra.items():
            if key in request and request[key] != value:
                raise ImportProblem('Conflicting SDK extra_body field')
            request[key] = value
        amendments.append({'field': 'extra_body', 'action': 'flatten_sdk_body_fields', 'keys': sorted(extra)})
    route = response.get('access_programs')
    if route:
        if request.get('access_programs') not in (None, route):
            raise ImportProblem('Recorded requested and served access_programs disagree')
        if request.get('access_programs') != route:
            request['access_programs'] = copy.deepcopy(route)
            amendments.append({'field': 'access_programs', 'action': 'restore_recorded_served_route'})
    if request.get('store') is not False:
        amendments.append({'field': 'store', 'action': 'disable_storage_for_editable_replay', 'original': request.get('store')})
        request['store'] = False
    # Metri's actual request/response contract, not a parallel approximation.
    from metri.server import validate_request, validate_target
    try:
        validate_request(request)
        validate_target(response)
    except (ValueError, KeyError, TypeError) as exc:
        raise ImportProblem(f'Metri cannot replay this call: {exc}') from None
    return request, copy.deepcopy(response), amendments


def canonical_history(value):
    """Lineage comparison only; imported JSON is never normalized this way.

    Inspect can omit nullable envelope fields when replaying an SDK output.
    Message lifecycle status is also envelope metadata, not message content.
    """
    if isinstance(value, list):
        return [canonical_history(v) for v in value]
    if isinstance(value, dict):
        return {k: canonical_history(v) for k, v in value.items() if v is not None and k != 'status'}
    return value


def selected(sample, event, options):
    if options.get('sample') and str(sample.get('id')) != options['sample'] and sample.get('uuid') != options['sample']:
        return False
    if options.get('epoch') is not None and sample.get('epoch') != options['epoch']:
        return False
    if options.get('role') and (event.get('role') or 'unspecified') != options['role']:
        return False
    if options.get('model'):
        model = options['model']
        request = (event.get('call') or {}).get('request')
        request_model = request.get('model') if isinstance(request, dict) else None
        if model not in (event.get('model'), request_model):
            return False
    return True


def analyze(sources, options):
    report, chains, diagnostics = [], [], []
    for source_index, source in enumerate(sources):
        for member, sample in source['samples']:
            events = sample.get('events') or []
            row = {'source': source_index, 'sample_member': member, 'sample_id': sample.get('id'),
                   'epoch': sample.get('epoch'), 'sample_error': bool(sample.get('error')),
                   'models': [], 'roles': [],
                   'selected_calls': 0, 'supported_calls': 0, 'failed_calls': 0, 'unsupported_calls': 0}
            local_chains = []
            for index, event in enumerate(events):
                if not isinstance(event, dict) or event.get('event') != 'model' or not selected(sample, event, options):
                    continue
                row['selected_calls'] += 1
                for key, value in (('models', event.get('model')), ('roles', event.get('role') or 'unspecified')):
                    if value not in row[key]:
                        row[key].append(value)
                location = {'source': source_index, 'sample_member': member, 'event_index': index,
                            'event_uuid': event.get('uuid'), 'role': event.get('role'), 'model': event.get('model')}
                if event.get('error'):
                    row['failed_calls'] += 1
                    diagnostics.append({**location, 'kind': 'failed_model_attempt', 'detail': 'Original failed attempt retained in source log'})
                    continue
                try:
                    resolved = hydrate(event, sample.get('attachments') or {})
                    request, response, amendments = normalize_call(resolved)
                except (ImportProblem, TypeError, KeyError) as exc:
                    row['unsupported_calls'] += 1
                    diagnostics.append({**location, 'kind': 'unsupported', 'detail': str(exc)})
                    continue
                row['supported_calls'] += 1
                call = {**location, 'request': request, 'response': response, 'amendments': amendments}
                # Only append to an exact continuing endpoint. A branch or changed
                # context starts a new trace with its complete recorded input.
                signature = {k: v for k, v in request.items() if k != 'input'}
                matches = []
                for chain in local_chains:
                    previous = chain['calls'][-1]
                    prefix = previous['request']['input'] + previous['response']['output']
                    if (chain['signature'] == signature and chain['role'] == event.get('role')
                            and len(request['input']) >= len(prefix)
                            and canonical_history(request['input'][:len(prefix)]) == canonical_history(prefix)):
                        matches.append(chain)
                if len(matches) == 1:
                    matches[0]['calls'].append(call)
                else:
                    chain = {'source': source_index, 'sample_member': member, 'sample_id': sample.get('id'),
                             'epoch': sample.get('epoch'), 'role': event.get('role'), 'signature': signature,
                             'calls': [call], 'split_reason': 'initial or no unique continuing history endpoint'}
                    local_chains.append(chain)
                    chains.append(chain)
            report.append(row)
    return {'samples': report, 'chains': chains, 'diagnostics': diagnostics,
            'supported_calls': sum(r['supported_calls'] for r in report),
            'unsupported_calls': sum(r['unsupported_calls'] for r in report),
            'failed_calls': sum(r['failed_calls'] for r in report)}


def public_report(result):
    return {k: v for k, v in result.items() if k != 'chains'} | {
        'traces': len(result['chains']), 'histories': [
            {k: chain[k] for k in ('source', 'sample_member', 'sample_id', 'epoch', 'role', 'split_reason')} |
            {'calls': len(chain['calls']), 'first_event_index': chain['calls'][0]['event_index'],
             'last_event_index': chain['calls'][-1]['event_index']}
            for chain in result['chains']]}


def safe_slug(text):
    return re.sub(r'[^a-z0-9]+', '-', str(text).lower()).strip('-')[:55] or 'trace'


def convert(paths, destination, options=None, allow_partial=False):
    options = options or {}
    destination = Path(destination).resolve()
    if destination.exists():
        raise ImportProblem('Destination already exists; use a new directory, never overwrite a live trace')
    sources = [read_source(path) for path in paths]
    if len({s['sha256'] for s in sources}) != len(sources):
        raise ImportProblem('Duplicate source files; specify each source once')
    result = analyze(sources, options)
    partial = result['unsupported_calls'] or any(s['status'] != 'success' for s in sources) or any(r['sample_error'] for r in result['samples'] if r['selected_calls'])
    if partial and not allow_partial:
        raise ImportProblem('Selected logs contain unsupported calls, failed samples, or incomplete evaluation status. Run inspect; use --allow-partial only for an explicitly partial import')
    if not result['chains']:
        raise ImportProblem('No replayable recorded Responses calls selected. Run inspect; do not manufacture a transcript from final messages')
    destination.mkdir(parents=True, exist_ok=False)
    try:
        manifest = {'format': FORMAT, 'options': options, 'partial_import': bool(partial), 'provider_calls': 0,
                    'sources': [], 'report': public_report(result), 'traces': []}
        for source in sources:
            relative = 'sources/' + source['sha256'] + '.eval'
            target = destination / relative
            target.parent.mkdir(exist_ok=True)
            shutil.copyfile(source['path'], target)
            manifest['sources'].append({'original_path': source['path'], 'path': relative,
                                        'sha256': source['sha256'], 'status': source['status']})
        catalog = {'active': None, 'traces': []}
        for number, chain in enumerate(result['chains'], 1):
            source = sources[chain['source']]
            trace_id = safe_slug(Path(source['path']).stem) + '-' + source['sha256'][:8] + f'-{number:03d}'
            name = (f"{Path(source['path']).stem[:45]} [{source['sha256'][:6]}] / "
                    f"{str(chain['sample_id'])[:28]} / e{chain['epoch']} / {chain['role'] or 'unspecified'} / part {number}")
            if partial:
                name = 'PARTIAL: ' + name
            entries, mappings = [], []
            for call in chain['calls']:
                for side, value in (('blue', call['request']), ('gray', call['response'])):
                    entries.append({'id': len(entries) + 1, 'side': side, 'status': 'approved' if side == 'blue' else 'received',
                                    'current_text': json.dumps(value, ensure_ascii=False), 'revision': 0,
                                    'source_eval_sha256': source['sha256'], 'source_event_index': call['event_index'],
                                    'source_event_uuid': call['event_uuid']})
                mappings.append({k: v for k, v in call.items() if k not in ('request', 'response')} |
                                {'blue': len(entries) - 1, 'gray': len(entries),
                                 'request_sha256': digest(call['request']), 'response_sha256': digest(call['response'])})
            state = {'version': 1, 'entries': entries, 'next_id': len(entries) + 1, 'busy': None, 'error': None,
                     'auto_mode': False, 'auto_generate': False, 'run_complete': False, 'draft_source': 'codex'}
            trace_dir = destination / 'data/traces' / trace_id
            write(trace_dir / 'session.json', state)
            write(destination / 'baseline' / trace_id / 'session.json', state)
            write(trace_dir / 'events.jsonl', {'kind': 'native_eval_import', 'source_sha256': source['sha256'], 'provider_calls': 0})
            note = ('Native API call import. Full recorded inputs and outputs preserved with disclosed transport amendments in manifest.json. '
                    'Names, bookmarks and app settings are auditor-only. This is an editable copy; later sent history does not become a new execution after a swap. '
                    'Metri does not execute the source environment. Future tool replies are authored simulation unless separately measured.')
            catalog['traces'].append({'id': trace_id, 'name': name[:160], 'environment_note': note})
            if catalog['active'] is None:
                catalog['active'] = trace_id
            write(destination / 'data/rails' / (trace_id + '.yml'), {'points': [
                {'message': 1, 'label': 'First recorded request'}, {'message': len(entries), 'label': 'Last recorded response'}]})
            manifest['traces'].append({'id': trace_id, 'source': chain['source'], 'sample_member': chain['sample_member'],
                                       'sample_id': chain['sample_id'], 'epoch': chain['epoch'], 'role': chain['role'],
                                       'split_reason': chain['split_reason'],
                                       'calls': len(chain['calls']), 'entries': len(entries), 'mapping': mappings})
        write(destination / 'data/traces.json', catalog)
        for filename in ('session.json', 'events.jsonl'):
            shutil.copyfile(destination / 'data/traces' / catalog['active'] / filename, destination / 'data' / filename)
        for filename in ('models.yml', 'templates.yml'):
            shutil.copyfile(HERE / filename, destination / filename)
        # Original-model regeneration must use the recorded provider, including
        # OpenRouter models absent from the user's default swap catalog.
        import yaml
        model_file = destination / 'models.yml'
        model_catalog = yaml.safe_load(model_file.read_text())
        for chain in result['chains']:
            first = chain['calls'][0]
            request = first['request']
            provider = first['model'].partition('/')[0]
            route = request.get('access_programs') or {}
            matches = [m for m in model_catalog['models'] if m['model'] == request['model']
                       and (m.get('access_programs') or {}) == route]
            if matches:
                if any(m['provider'] != provider for m in matches):
                    raise ImportProblem('Bundle model catalog conflicts with recorded provider')
                continue
            key = 'native-' + digest([provider, request['model'], route])[:12]
            option = {'id': key, 'slug': safe_slug(request['model']) + '-' + key[-6:],
                      'provider': provider, 'model': request['model'],
                      'reasoning_effort': None, 'max_output_tokens': None}
            if route:
                option['access_programs'] = route
            model_catalog['models'].append(option)
        model_file.write_text(yaml.safe_dump(model_catalog, sort_keys=False))
        write(destination / 'manifest.json', manifest)
        check = verify(destination)
        write(destination / 'VERIFICATION.json', check)
        return {'directory': str(destination), 'traces': len(catalog['traces']), 'calls': result['supported_calls'],
                'entries': result['supported_calls'] * 2, 'partial_import': bool(partial), 'verification': check['status']}
    except Exception:
        # Keep a failed bundle for diagnosis; it is never served automatically.
        (destination / 'IMPORT_FAILED').write_text('Import did not complete. Inspect the source and use a new destination.\n')
        raise


def join(directory, destination, groups, baseline_only=False):
    """Adjoin recorded histories for reading; never construct a new model history."""
    root, destination = Path(directory).resolve(), Path(destination).resolve()
    if destination.exists():
        raise ImportProblem('Destination already exists; use a new directory')
    check = verify(root, baseline_only=baseline_only)
    if check['status'] != 'verified':
        raise ImportProblem('Source has runtime edits; use --baseline-only explicitly to join original recorded calls')
    original = json.loads((root / 'manifest.json').read_text())
    if any(t.get('segments') for t in original['traces']):
        raise ImportProblem('Join from the original session bundle, not an already joined bundle')
    if not isinstance(groups, dict) or not isinstance(groups.get('groups'), list) or not groups['groups']:
        raise ImportProblem('Groups must contain a nonempty groups list')
    traces = {t['id']: (i, t) for i, t in enumerate(original['traces'])}
    seen, ids = set(), set()
    for group in groups['groups']:
        ident, name, members = group.get('id'), group.get('name'), group.get('trace_ids')
        if not isinstance(ident, str) or not re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,119}', ident) or ident in ids:
            raise ImportProblem('Group IDs must be unique safe slugs')
        if not isinstance(name, str) or not name.strip() or not isinstance(members, list) or not members:
            raise ImportProblem('Each group needs a name and nonempty trace_ids')
        ids.add(ident)
        indices, contexts = [], set()
        for tid in members:
            if tid not in traces or tid in seen:
                raise ImportProblem('Each original trace must occur exactly once')
            seen.add(tid)
            index, trace = traces[tid]
            indices.append(index)
            contexts.add(tuple(trace[k] for k in ('source', 'sample_member', 'epoch', 'role')))
        if len(contexts) != 1 or indices != sorted(indices):
            raise ImportProblem('A group must preserve source order within one source/sample/epoch/role')
    if seen != set(traces):
        raise ImportProblem('Groups must include every original trace exactly once')
    manifest = copy.deepcopy(original)
    manifest['traces'] = []
    manifest['joined_from'] = {'path': str(root), 'manifest_sha256': digest((root / 'manifest.json').read_bytes()),
                             'baseline_only': baseline_only, 'semantics': 'display grouping; independent recorded request histories'}
    catalog = {'active': groups['groups'][0]['id'], 'traces': []}
    destination.mkdir(parents=True)
    try:
        shutil.copytree(root / 'sources', destination / 'sources')
        for filename in ('models.yml', 'templates.yml'):
            shutil.copyfile(root / filename, destination / filename)
        write(destination / 'provenance/source_manifest.json', original)
        write(destination / 'provenance/groups.json', groups)
        for group in groups['groups']:
            entries, mappings, segments, points = [], [], [], []
            for number, tid in enumerate(group['trace_ids'], 1):
                chain_index, trace = traces[tid]
                state = json.loads(bundle_path(root, f'baseline/{tid}/session.json').read_text())
                offset = len(entries)
                label = f'Session {number}'
                boundary = {'label': label, 'source_trace_id': tid, 'chain_index': chain_index,
                            'reason': trace['split_reason']}
                for old in state['entries']:
                    entry = copy.deepcopy(old)
                    entry['source_entry_id'] = old['id']
                    entry['source_trace_id'] = tid
                    entry['id'] = len(entries) + 1
                    if entry['id'] == offset + 1:
                        entry['history_boundary'] = boundary
                    entries.append(entry)
                for old in trace['mapping']:
                    mapping = copy.deepcopy(old)
                    mapping['blue'] += offset
                    mapping['gray'] += offset
                    mappings.append(mapping)
                segments.append({'source_trace_id': tid, 'chain_index': chain_index,
                                 'first_entry': offset + 1, 'last_entry': len(entries), 'label': label})
                rail = root / 'data/rails' / (tid + '.yml')
                if rail.exists():
                    import yaml
                    for point in (yaml.safe_load(rail.read_text()) or {}).get('points', []):
                        if isinstance(point.get('message'), int) and 1 <= point['message'] <= len(state['entries']):
                            points.append(dict(point, message=point['message'] + offset))
                points.append({'message': offset + 1, 'label': label + ' recorded context'})
            state = {'version': 1, 'entries': entries, 'next_id': len(entries) + 1, 'busy': None, 'error': None,
                     'auto_mode': False, 'auto_generate': False, 'run_complete': False, 'draft_source': 'codex'}
            ident = group['id']
            for folder in ('baseline', 'data/traces'):
                write(destination / folder / ident / 'session.json', state)
            write(destination / 'data/traces' / ident / 'events.jsonl',
                  {'kind': 'native_histories_joined', 'source_trace_ids': group['trace_ids'], 'provider_calls': 0})
            # Combine labels sharing a position so navigation remains unambiguous.
            merged = {}
            for point in points:
                merged.setdefault(point['message'], []).append(point['label'])
            write(destination / 'data/rails' / (ident + '.yml'), {'points': [
                {'message': message, 'label': ' · '.join(dict.fromkeys(labels))}
                for message, labels in sorted(merged.items())]})
            catalog['traces'].append({'id': ident, 'name': group['name'], 'environment_note':
                'Joined reading view of separate recorded sessions. Every API request retains its own complete input. '
                'Edits propagate within a session and stop at the next recorded context boundary. '
                'Boundary context is expandable; raw JSON is authoritative. No model calls or simulated history added.'})
            first = traces[group['trace_ids'][0]][1]
            manifest['traces'].append({k: first[k] for k in ('source', 'sample_member', 'sample_id', 'epoch', 'role')} |
                {'id': ident, 'split_reason': 'display join with explicit independent history boundaries',
                 'calls': len(mappings), 'entries': len(entries), 'mapping': mappings, 'segments': segments})
        write(destination / 'manifest.json', manifest)
        write(destination / 'data/traces.json', catalog)
        for filename in ('session.json', 'events.jsonl'):
            shutil.copyfile(destination / 'data/traces' / catalog['active'] / filename, destination / 'data' / filename)
        check = verify(destination)
        write(destination / 'VERIFICATION.json', check)
        return {'directory': str(destination), 'traces': len(catalog['traces']),
                'histories': len(traces), 'calls': sum(t['calls'] for t in manifest['traces']),
                'verification': check['status'], 'provider_calls': 0}
    except Exception:
        (destination / 'IMPORT_FAILED').write_text('Join did not complete. Inspect evidence and use a new destination.\n')
        raise


def verification_histories(manifest, actual):
    """Resolve display groups to all native chains exactly once, in source order."""
    if not any(t.get('segments') for t in manifest['traces']):
        if len(actual['chains']) != len(manifest['traces']):
            raise ImportProblem('Trace count differs from selected source histories')
        return [(chain['calls'], {}) for chain in actual['chains']]
    seen, histories = set(), []
    for trace in manifest['traces']:
        calls, boundaries, contexts, indices = [], {}, set(), []
        for segment in trace.get('segments', []):
            index = segment['chain_index']
            if not isinstance(index, int) or index < 0 or index >= len(actual['chains']) or index in seen:
                raise ImportProblem('Joined native history duplicated or unknown')
            seen.add(index)
            indices.append(index)
            chain = actual['chains'][index]
            contexts.add(tuple(chain[k] for k in ('source', 'sample_member', 'epoch', 'role')))
            start = 2 * len(calls) + 1
            calls.extend(chain['calls'])
            if segment['first_entry'] != start or segment['last_entry'] != 2 * len(calls):
                raise ImportProblem('Joined session boundary does not match native calls')
            boundaries[start] = {'label': segment['label'], 'source_trace_id': segment['source_trace_id'],
                                 'chain_index': index, 'reason': chain['split_reason']}
        if not calls or len(contexts) != 1 or indices != sorted(indices):
            raise ImportProblem('Joined histories cross source contexts or reorder native sessions')
        histories.append((calls, boundaries))
    if seen != set(range(len(actual['chains']))):
        raise ImportProblem('Joined bundle omits native histories')
    return histories


def bundle_path(root, relative):
    path = (root / relative).resolve()
    if not path.is_relative_to(root.resolve()):
        raise ImportProblem('Bundle path escapes its root')
    return path


def verify(directory, baseline_only=False):
    root = Path(directory).resolve()
    manifest = json.loads((root / 'manifest.json').read_text())
    if manifest.get('format') != FORMAT:
        raise ImportProblem('Unsupported import manifest format')
    sources = []
    for source in manifest['sources']:
        path = bundle_path(root, source['path'])
        if digest(path.read_bytes()) != source['sha256']:
            raise ImportProblem('Source log hash mismatch')
        sources.append(read_source(path))
    actual = analyze(sources, manifest.get('options') or {})
    histories = verification_histories(manifest, actual)
    catalog = json.loads((root / 'data/traces.json').read_text())
    changed, checked = [], 0
    for trace, (calls, boundaries) in zip(manifest['traces'], histories):
        trace_id = trace['id']
        base = json.loads(bundle_path(root, f'baseline/{trace_id}/session.json').read_text())
        if len(base['entries']) != 2 * len(calls) or len(trace['mapping']) != len(calls):
            raise ImportProblem('Baseline call count mismatch')
        for entry in base['entries']:
            if entry.get('history_boundary') != boundaries.get(entry['id']):
                raise ImportProblem('Baseline session boundary metadata mismatch')
        for i, call in enumerate(calls):
            mapping = trace['mapping'][i]
            if mapping['event_index'] != call['event_index'] or mapping['amendments'] != call['amendments']:
                raise ImportProblem('Source mapping/amendments mismatch')
            for offset, key in enumerate(('request', 'response')):
                entry = base['entries'][2*i+offset]
                if (mapping['blue'] != 2*i+1 or mapping['gray'] != 2*i+2 or
                        entry['side'] != ('blue' if offset == 0 else 'gray') or
                        json.loads(entry['current_text']) != call[key] or digest(call[key]) != mapping[key+'_sha256']):
                    raise ImportProblem('Baseline request/response differs from native call')
                checked += 1
        if not baseline_only:
            path = root / 'data/session.json' if trace_id == catalog['active'] else bundle_path(root, f'data/traces/{trace_id}/session.json')
            current = json.loads(path.read_text())
            comparable = lambda s: [(e['id'], e['side'], json.loads(e['current_text']), e.get('history_boundary')) for e in s['entries']]
            if comparable(current) != comparable(base):
                changed.append(trace_id)
    return {'status': 'runtime_modified' if changed else 'verified', 'verified_entries': checked,
            'source_files': len(sources), 'traces': len(manifest['traces']), 'runtime_modified_traces': changed,
            'baseline_only': baseline_only, 'provider_calls': 0}


def load_credentials(path):
    if not path:
        return
    for line in Path(path).expanduser().read_text().splitlines():
        name, sep, value = line.strip().partition('=')
        if sep and name in ('OPENROUTER_KEY', 'OPENROUTER_API_KEY'):
            os.environ['OPENROUTER_API_KEY'] = value.strip().strip('\"\'')
            return
    raise ImportProblem('Credential file has no recognized OpenRouter assignment')


def serve(directory, port, background=False, openrouter_env=None):
    root = Path(directory).resolve()
    verify(root, baseline_only=True)
    load_credentials(openrouter_env)
    if background:
        with socket.socket() as s:
            if s.connect_ex(('127.0.0.1', port)) == 0:
                raise ImportProblem('Port is already occupied; existing server left untouched')
        command = [sys.executable, '-m', 'metri.eval_import', 'serve', str(root), '--port', str(port)]
        with (root / 'server.log').open('ab') as log:
            proc = subprocess.Popen(command, cwd=HERE.parent, stdin=subprocess.DEVNULL,
                                    stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        write(root / 'server-process.json', {'pid': proc.pid, 'command': command, 'port': port})
        for _ in range(100):
            if proc.poll() is not None:
                raise ImportProblem('Server exited; inspect bundle server.log')
            try:
                with urllib.request.urlopen(f'http://127.0.0.1:{port}/api/traces', timeout=1) as response:
                    catalog = json.load(response)
                expected = json.loads((root / 'data/traces.json').read_text())
                if catalog['active'] == expected['active']:
                    return {'url': f'http://127.0.0.1:{port}/', 'pid': proc.pid, 'traces': len(catalog['traces']), 'provider_calls': 0}
            except OSError:
                pass
            time.sleep(.1)
        raise ImportProblem('Server did not become ready; inspect server-process.json and server.log')
    from metri import server
    server.DATA = root / 'data'
    server.STATE_FILE = server.DATA / 'session.json'
    server.EVENTS_FILE = server.DATA / 'events.jsonl'
    server.MODELS_FILE = root / 'models.yml'
    server.TEMPLATES_FILE = root / 'templates.yml'
    print(json.dumps({'openai_ready': bool(server.api_key()), 'openrouter_ready': bool(server.openrouter_key()),
                      'codex_notifications_bound': bool(server.CODEX_THREAD_ID)}), flush=True)
    sys.argv = [sys.argv[0], '--port', str(port)]
    server.main()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    for name in ('inspect', 'convert'):
        p = commands.add_parser(name)
        p.add_argument('files', nargs='+', type=Path)
        p.add_argument('--sample', help='Exact sample id or UUID')
        p.add_argument('--epoch', type=int)
        p.add_argument('--role', help='Exact recorded role, or unspecified')
        p.add_argument('--model', help='Exact event model or request model')
        if name == 'convert':
            p.add_argument('--out', required=True, type=Path)
            p.add_argument('--allow-partial', action='store_true')
    p = commands.add_parser('join', help='Join recorded sessions for reading without merging their model histories')
    p.add_argument('directory', type=Path)
    p.add_argument('--out', required=True, type=Path)
    p.add_argument('--groups', required=True, type=Path, help='JSON: groups of {id, name, trace_ids} in source order')
    p.add_argument('--baseline-only', action='store_true', help='Explicitly use recorded originals even if source runtime was edited')
    p = commands.add_parser('verify')
    p.add_argument('directory', type=Path)
    p.add_argument('--baseline-only', action='store_true')
    p = commands.add_parser('serve')
    p.add_argument('directory', type=Path)
    p.add_argument('--port', type=int, default=8806)
    p.add_argument('--background', action='store_true')
    p.add_argument('--openrouter-env', type=Path, help='Local credential file; parsed, never executed or copied')
    args = parser.parse_args(argv)
    try:
        if args.command in ('inspect', 'convert'):
            options = {k: getattr(args, k) for k in ('sample', 'epoch', 'role', 'model')}
            if args.command == 'inspect':
                result = public_report(analyze([read_source(p) for p in args.files], options))
            else:
                result = convert(args.files, args.out, options, args.allow_partial)
        elif args.command == 'join':
            result = join(args.directory, args.out, json.loads(args.groups.read_text()), args.baseline_only)
        elif args.command == 'verify':
            result = verify(args.directory, args.baseline_only)
        else:
            result = serve(args.directory, args.port, args.background, args.openrouter_env)
        if result is not None:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        return 2 if result and result.get('status') == 'runtime_modified' else 0
    except (ImportProblem, OSError, ValueError, KeyError, TypeError) as exc:
        print(json.dumps({'error': str(exc) if isinstance(exc, ImportProblem) else type(exc).__name__, 'provider_calls': 0}), file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
