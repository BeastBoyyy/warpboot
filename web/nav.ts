// The links between the pages, in the header of each one.
const PAGES: [href: string, name: string, what: string][] = [
  ['./', 'Linux', 'A RISC-V computer that runs Linux, emulated by compute shaders on your GPU. Click the terminal and type: uname -a, hello, cat /proc/cpuinfo.'],
  ['./?wall=1024&snapshot=./booted.snap', '1,024 Linuxes', 'Every cell is a whole Linux computer. Click one and type into it, or press F2 and type to all of them at once.'],
  ['./swarm.html', 'Agent swarm', 'Eight simulated agents repair a script; a thousand Linux computers test every attempt.'],
  ['./faults.html', 'Fault lab', 'Flip one bit in each of a thousand Linux computers and see what breaks.'],
  ['./harness.html?plant=mulhu', 'Bug hunt', 'A bug is planted in the GPU core; the test harness finds the instruction that went wrong.'],
];

/** Adds the links after the title. `current`: the href of this page, if it is one of them. Returns what this page is. */
export function nav(current?: string): string {
  const e = document.createElement('nav');
  e.append(...PAGES.map(([href, name, what]) => {
    const a = document.createElement('a');
    a.href = href; a.textContent = name; a.title = what;
    if (href === current) a.setAttribute('aria-current', 'page');
    return a;
  }));
  document.querySelector('h1')!.after(e);
  return PAGES.find(([href]) => href === current)?.[2] ?? '';
}
