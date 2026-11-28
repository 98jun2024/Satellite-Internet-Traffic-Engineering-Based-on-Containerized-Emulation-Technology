#!/usr/bin/env python3
"""Project-local Node 22 installer. No sudo, apt changes, npm install, or system replacement.
python3 install_node22.py --project ~/srv6_linux_v4
Optional offline: --archive /path/node-v22.23.5-linux-x64.tar.xz --shasums /path/SHASUMS256.txt
"""
import argparse,hashlib,json,os,platform,re,shutil,subprocess,tarfile,urllib.request
from pathlib import Path
VERSION='22.23.5'
BASE='https://nodejs.org/download/release/v'+VERSION+'/'

def artifact(machine):
    arch={'x86_64':'x64','amd64':'x64','aarch64':'arm64','arm64':'arm64'}.get(machine.lower())
    if not arch:raise RuntimeError('Unsupported architecture: '+machine)
    return 'node-v'+VERSION+'-linux-'+arch

def expected_hash(text,name):
    for line in text.splitlines():
        parts=line.split()
        if len(parts)==2 and parts[1].lstrip('*')==name and re.fullmatch('[0-9a-fA-F]{64}',parts[0]):return parts[0].lower()
    raise RuntimeError('Official checksum entry not found: '+name)

def download(url,dest):
    print('Downloading '+url,flush=True)
    req=urllib.request.Request(url,headers={'User-Agent':'SRv6-v4-node-setup/1'})
    with urllib.request.urlopen(req,timeout=45) as response,dest.open('wb') as f:shutil.copyfileobj(response,f,1024*1024)

def validate(node):
    code="if(Number(process.versions.node.split('.')[0])<22||typeof Object.fromEntries!=='function'||typeof require('fs').rmSync!=='function')process.exit(2);console.log(process.version)"
    p=subprocess.run([str(node),'-e',code],capture_output=True,text=True,timeout=10)
    if p.returncode:raise RuntimeError('Node cannot run on this Linux: '+p.stderr.strip())
    return p.stdout.strip()

def install(project,machine,archive=None,shasums=None):
    project=Path(project).expanduser().resolve()
    if not (project/'experiments/m5-srv6/run.py').is_file():raise RuntimeError('--project must point to the extracted srv6_linux_v4 directory')
    prefix=artifact(machine);name=prefix+'.tar.xz';runtime=project/'.runtime/node22';node=runtime/'bin/node'
    if node.exists():
        print('Existing project-local Node: '+validate(node));return node
    cache=runtime/'downloads';cache.mkdir(parents=True,exist_ok=True)
    if bool(archive)!=bool(shasums):raise RuntimeError('--archive and --shasums must be supplied together')
    if archive:
        package=Path(archive).expanduser().resolve();checksums=Path(shasums).expanduser().resolve()
        if package.name!=name:raise RuntimeError('Expected archive for this architecture: '+name)
    else:
        package=cache/name;checksums=cache/'SHASUMS256.txt'
        download(BASE+'SHASUMS256.txt',checksums)
        if not package.exists():
            partial=cache/(name+'.partial');download(BASE+name,partial);partial.replace(package)
    digest=hashlib.sha256()
    with package.open('rb') as f:
        for chunk in iter(lambda:f.read(1024*1024),b''):digest.update(chunk)
    expected=expected_hash(checksums.read_text(),name)
    if digest.hexdigest()!=expected:raise RuntimeError('SHA256 mismatch; remove the cached archive and retry. No executable installed.')
    node.parent.mkdir(parents=True,exist_ok=True);temporary=node.with_suffix('.tmp')
    # Extract only this exact regular file; do not extract archive paths or symlinks.
    with tarfile.open(package,'r:xz') as tar:
        member=tar.getmember(prefix+'/bin/node')
        if not member.isfile():raise RuntimeError('Node archive member is not a regular file')
        with tar.extractfile(member) as src,temporary.open('wb') as dest:shutil.copyfileobj(src,dest)
        license_member=tar.getmember(prefix+'/LICENSE')
        if license_member.isfile():
            with tar.extractfile(license_member) as src,(runtime/'LICENSE').open('wb') as dest:shutil.copyfileobj(src,dest)
    temporary.chmod(0o755)
    version=validate(temporary);temporary.replace(node)
    (runtime/'install.json').write_text(json.dumps(dict(version=version,source=BASE+name,archive_sha256=expected),indent=2))
    print('Installed '+version+' at '+str(node));return node

def main():
    ap=argparse.ArgumentParser();ap.add_argument('--project',default='.');ap.add_argument('--archive');ap.add_argument('--shasums');a=ap.parse_args()
    if platform.system()!='Linux':raise SystemExit('Run this installer on your Linux machine, not Windows.')
    if os.geteuid()==0:raise SystemExit('Run with python3 as your normal user; installation needs no sudo.')
    try:node=install(a.project,platform.machine(),a.archive,a.shasums)
    except Exception as e:raise SystemExit('Installation failed: '+str(e))
    print('System node is unchanged. Use the installed absolute path through NODE_BIN.')
if __name__=='__main__':main()
