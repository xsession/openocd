"""One-shot migration: consolidate root docs into docs/ and rename everything to snake_case.

Handles: git mv of files, rewrite of intra-repo links in markdown/yml/scripts.
"""
import os
import re
import subprocess
import sys

DRY = '--dry' in sys.argv

renames = {}  # old repo-relative path -> new repo-relative path


def snake(name):
    """kebab-case / mixed -> snake_case, lowercased. Preserves extension."""
    stem, dot, ext = name.rpartition('.')
    if not dot or stem == '':
        stem, ext = name, ''
    s = stem.replace('-', '_')
    # camelCase boundaries -> snake
    s = re.sub(r'(?<=[a-z0-9])(?=[A-Z])', '_', s)
    s = re.sub(r'(?<=[A-Z])(?=[A-Z][a-z])', '_', s)
    s = s.lower().strip('_')
    s = re.sub(r'_+', '_', s)
    return s + ('.' + ext if ext else '')


def plan():
    # 1. root documentation files -> docs/project/
    root_docs = {
        'docs/project/hacking.md': 'docs/project/hacking.md',
        'docs/project/bugs.md': 'docs/project/bugs.md',
        'docs/project/todo.md': 'docs/project/todo.md',
        'docs/project/changelog.md': 'docs/project/changelog.md',
        'docs/project/authors.md': 'docs/project/authors.md',
        'docs/project/authors_changelog.md': 'docs/project/authors_changelog.md',
        'docs/project/contributing.md': 'docs/project/contributing.md',
        'docs/project/security.md': 'docs/project/security.md',
        'docs/project/ci_issues_and_fixes.md': 'docs/project/ci_issues_and_fixes.md',
    }
    renames.update(root_docs)

    # 2. every file under docs/ (except docs/doc texinfo manual) -> snake_case
    for dirpath, dirnames, filenames in os.walk('docs'):
        dirnames[:] = [d for d in dirnames if d not in ('doc',)]
        # snake the directory names themselves
        rel_dir = dirpath.replace(os.sep, '/')
        new_dir_parts = [snake(p) if p != 'docs' else p for p in rel_dir.split('/')]
        new_dir = '/'.join(new_dir_parts)
        for fn in filenames:
            old = f'{rel_dir}/{fn}' if rel_dir != '.' else fn
            new_fn = snake(fn)
            new = f'{new_dir}/{new_fn}'
            if old != new:
                renames[old] = new


def do_moves():
    os.makedirs('docs/project', exist_ok=True)
    # ensure target dirs exist
    for new in renames.values():
        os.makedirs(os.path.dirname(new), exist_ok=True)
    moved = 0
    for old, new in sorted(renames.items()):
        if not os.path.exists(old):
            print(f'SKIP missing: {old}')
            continue
        if old == new:
            continue
        # case-only or content moves both via git mv (two-step for case-only on windows)
        try:
            if old.lower() == new.lower() and old != new:
                tmp = old + '.tmpmv'
                subprocess.run(['git', 'mv', old, tmp], check=True, capture_output=True)
                subprocess.run(['git', 'mv', tmp, new], check=True, capture_output=True)
            else:
                subprocess.run(['git', 'mv', old, new], check=True, capture_output=True)
            moved += 1
        except subprocess.CalledProcessError as e:
            print(f'FAIL git mv {old}: {e.stderr.decode()[:120]}')
    print(f'moved {moved} files')


def rewrite_refs():
    """Rewrite textual references across the repo."""
    # build basename map for markdown-link style references inside docs
    link_pairs = sorted(renames.items(), key=lambda kv: -len(kv[0]))
    exts = ('.md', '.yml', '.yaml', '.sh', '.ps1', '.bat', '.txt', '.cmake', '.py', '.json', '')
    changed = 0
    for dirpath, dirnames, filenames in os.walk('.'):
        dirnames[:] = [d for d in dirnames if d not in ('.git', 'node_modules', 'gui', 'build', '.build')]
        for fn in filenames:
            p = os.path.join(dirpath, fn)
            if os.path.getsize(p) > 2_000_000:
                continue
            try:
                with open(p, encoding='utf-8') as f:
                    c = f.read()
            except (UnicodeDecodeError, PermissionError):
                continue
            orig = c
            for old, new in link_pairs:
                old_base = os.path.basename(old)
                new_base = os.path.basename(new)
                # full path references
                if old != new:
                    c = c.replace(old, new)
                # basename references in docs links (only when unambiguous snake rename)
                if old_base != new_base and '/' not in old_base:
                    # only rewrite when it appears in a link-ish or path-ish context
                    c = re.sub(r'(?<=[(/`"\s])' + re.escape(old_base) + r'(?=[)`"\s):])',
                               new_base, c)
            if c != orig:
                with open(p, 'w', encoding='utf-8', newline='') as f:
                    f.write(c)
                changed += 1
    print(f'rewrote refs in {changed} files')


def main():
    plan()
    print(f'planned {len(renames)} renames')
    for old, new in sorted(renames.items()):
        print(f'  {old} -> {new}')
    if DRY:
        return
    do_moves()
    rewrite_refs()


if __name__ == '__main__':
    main()
