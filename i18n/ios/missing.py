#!/usr/bin/env python3
"""List Chinese UI strings in Swift that have no English in i18n/ios/*.strings.

Looks at string literals the system translates: String(localized: "…"), and literals passed straight to SwiftUI
(Text("…"), Button("…"), .navigationTitle("…") …). Prompts for the model and data (tool descriptions, folder names)
are plain String values and are not checked.
Run:  python3 i18n/ios/missing.py        exits 1 and prints file:line | text when something is missing
(server/test/i18n-consistency.test.ts runs it.)
A \\(value) in the literal is shown as %@; in the .strings key write %lld for an Int, %@ for a String.
"""
import re, glob, os, sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.chdir(ROOT)
ENTRY=re.compile(r'^\s*"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)"\s*;\s*$')
table={}
for f in glob.glob('i18n/ios/*.strings'):
    for l in open(f,encoding='utf-8'):
        m=ENTRY.match(l.strip())
        if m: table[m.group(1)]=m.group(2)
CJK=re.compile(r'[\u4e00-\u9fff]')
norm=lambda k: re.sub(r'%(\d+\$)?(lld|@|d|\.\d+f|ld|lf)|\$\{\w+\}','%@',k)
have={norm(k) for k in table}
def literals(src):
    """yield (start, text_with_interp_as_{expr}, exprs) for each "..." literal (skips comments, multi-line \"\"\" )"""
    i=0;n=len(src)
    while i<n:
        c=src[i]
        if src.startswith('//',i):
            j=src.find('\n',i); i=n if j<0 else j; continue
        if src.startswith('/*',i):
            j=src.find('*/',i); i=n if j<0 else j+2; continue
        if src.startswith('#"',i):  # raw string: skip
            j=src.find('"#',i+2); i=n if j<0 else j+2; continue
        if src.startswith('"""',i):
            j=src.find('"""',i+3); i=n if j<0 else j+3; continue
        if c=='"':
            j=i+1; out=''; exprs=[]
            while j<n and src[j]!='"':
                if src[j]=='\\' and j+1<n and src[j+1]=='(':
                    d=1;k=j+2
                    while k<n and d:
                        if src[k]=='"':
                            k+=1
                            while k<n and src[k]!='"': k+= 2 if src[k]=='\\' else 1
                        elif src[k]=='(': d+=1
                        elif src[k]==')': d-=1
                        k+=1
                    exprs.append(src[j+2:k-1]); out+='%@'; j=k
                elif src[j]=='\\': out+=src[j:j+2]; j+=2
                elif src[j]=='\n': break
                else: out+=src[j]; j+=1
            yield i,out,exprs
            i=j+1; continue
        i+=1
CTX=re.compile(r'(String\(localized:\s*|\b(?:Text|Button|Label|Toggle|Picker|Section|TextField|SecureField|Menu|NavigationLink|DisclosureGroup|ProgressView|LabeledContent|Link|ShareLink|ContentUnavailableView|Stepper|DatePicker|CommandMenu|GroupBox|item|action|planTitle|IntentDescription|Summary)\(\s*|\.(?:navigationTitle|alert|confirmationDialog|help|accessibilityLabel|accessibilityHint|accessibilityValue|configurationDisplayName|description|badge)\(\s*|(?:prompt|title|shortTitle|message|footer|header|text|subtitle|placeholder|label|LocalizedStringResource\s*=|TypeDisplayRepresentation\s*=|:)\s*:?\s*)$')
files=[f for d in ('Ardelva','Extensions','Mac') for f in glob.glob(d+'/**/*.swift',recursive=True)]
miss={}
for f in files:
    src=open(f,encoding='utf-8').read()
    for pos,text,exprs in literals(src):
        if not CJK.search(text): continue
        before=src[max(0,pos-60):pos]
        m=CTX.search(before)
        if not m: continue
        strict=bool(re.search(r'(String\(localized:\s*|\b[A-Z]\w+\(\s*|\.\w+\(\s*)$',before))
        if not strict: continue
        if norm(text) in have: continue
        line=src.count('\n',0,pos)+1
        miss.setdefault(text,(f'{f}:{line}',exprs,before.split('\n')[-1].strip()[-30:]))
for k,(w,e,b) in sorted(miss.items(), key=lambda kv: kv[1][0]): print(w,'|',k,'|',', '.join(e))
if miss: print(f'{len(miss)} UI strings have no English. Add them to i18n/ios/*.strings (reuse the web/server wording), then run python3 i18n/ios/build.py', file=sys.stderr)
sys.exit(1 if miss else 0)
