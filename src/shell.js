// A small tokenizer for bash and PowerShell command lines. It is not a full shell
// parser: it only splits a line well enough to see which words each command receives.

const MAX_DEPTH = 6;

/**
 * Split a command line into commands.
 *
 * Each command is { words, reads, pipedFrom, pipedTo, captured, heredocs }:
 *   words     the arguments, with quotes removed
 *   reads     words that follow "<" (the shell reads these files)
 *   pipedFrom / pipedTo   the neighbouring commands in a pipeline
 *   captured  true when the output is used by another command: $(...), (...), backticks
 *   heredocs  bodies of "<<" blocks and "<<<" strings given to this command
 */
export function parseCommands(line, dialect = "bash", depth = 0, captured = false) {
  const ps = dialect === "powershell";
  const commands = [];
  const nested = [];
  const pending = [];
  let previous = null;
  let command = newCommand(captured);
  let word = null;
  let redirect = null;
  let comma = false;
  let arithmeticEnd = 0;
  let i = 0;

  const add = (text) => {
    word ??= { value: "", quoted: false };
    word.value += text;
  };
  const endWord = () => {
    if (word) {
      if (redirect === "<") command.reads.push(word);
      // A here-string is text on standard input, like the body of a "<<" block.
      else if (redirect === "<<<") command.heredocs.push(word.value);
      else if (redirect === null) command.words.push(comma ? { ...word, afterComma: true } : word);
      comma = false;
      redirect = null;
      word = null;
    }
  };
  const endCommand = (pipe = false) => {
    endWord();
    redirect = null;
    const used = command.words.length || command.reads.length || command.heredocs.length;
    if (used) {
      commands.push(command);
      if (previous) {
        previous.pipedTo = command;
        command.pipedFrom = previous;
      }
    }
    previous = pipe ? (used ? command : previous) : null;
    command = newCommand(captured);
  };
  // Nested commands remember the command they were written in.
  const nest = (inner, isCaptured, parent) => {
    // Too deep to follow: leave a marker, so the caller blocks rather than miss a command.
    if (depth >= MAX_DEPTH) {
      nested.push({ ...newCommand(isCaptured), tooDeep: true, parent });
      return [];
    }
    const found = parseCommands(inner, dialect, depth + 1, isCaptured);
    for (const one of found) one.parent ??= parent;
    nested.push(...found);
    return found;
  };
  const substitute = (inner, parent = command) => nest(inner, true, parent);
  // Index of the ")" that closes the "(" just before `from`.
  const closing = (from, open = "(", close = ")") => {
    let level = 1;
    let quote = null;
    for (let j = from; j < line.length; j++) {
      const c = line[j];
      if (quote) {
        if (c === quote) quote = null;
        else if (c === "\\" && !ps && quote === '"') j++;
      } else if (ps && c === "<" && line[j + 1] === "#") {
        const end = line.indexOf("#>", j + 2);
        j = end === -1 ? line.length : end + 1;
      } else if (ps && c === "#" && /[\s;{(]/.test(line[j - 1] ?? " ")) {
        const end = line.indexOf("\n", j);
        j = end === -1 ? line.length : end;
      } else if (c === "'" || c === '"') quote = c;
      else if (c === "\\" && !ps) j++;
      else if (c === open) level++;
      else if (c === close && --level === 0) return j;
    }
    return line.length;
  };
  // The backtick that ends `...`: an escaped one ("\`") starts a nested substitution instead.
  const backtickEnd = (from) => {
    for (let j = from; j < line.length; j++) {
      if (line[j] === "\\") j++;
      else if (line[j] === "`") return j;
    }
    return line.length;
  };
  // Inside `...`, "\`", "\\" and "\$" stand for the plain character.
  const backtickBody = (from, end) => line.slice(from, end).replace(/\\([`\\$])/g, "$1");

  while (i < line.length) {
    const c = line[i];
    const next = line[i + 1];

    if (ps && c === "@" && (next === "'" || next === '"')) {
      const end = line.indexOf(`\n${next}@`, i + 2);
      const body = line.slice(i + 2, end === -1 ? line.length : end).replace(/^\r?\n/, "");
      add(body);
      word.quoted = true;
      if (next === '"') for (const m of body.matchAll(/\$\(([^()]*)\)/g)) substitute(m[1]);
      i = end === -1 ? line.length : end + 3;
    } else if (c === "'") {
      let end = line.indexOf("'", i + 1);
      if (end === -1) end = line.length;
      add(line.slice(i + 1, end));
      word.quoted = true;
      i = end + 1;
    } else if (c === '"') {
      add("");
      word.quoted = true;
      let j = i + 1;
      for (; j < line.length && line[j] !== '"'; j++) {
        const d = line[j];
        if (!ps && d === "\\" && '"\\$`'.includes(line[j + 1] ?? "")) add(line[++j]);
        else if (ps && d === "`") add(line[++j] ?? "");
        else if (d === "$" && line[j + 1] === "(") {
          const end = closing(j + 2);
          substitute(line.slice(j + 2, end));
          add(line.slice(j, end + 1));
          j = end;
        } else if (!ps && d === "`") {
          const end = backtickEnd(j + 1);
          substitute(backtickBody(j + 1, end));
          j = end;
        } else add(d);
      }
      i = j + 1;
    } else if (!ps && c === "\\") {
      if (next === "\n") i += 2;
      else {
        // Keep Windows paths readable: "C:\app\.env" would otherwise lose its separators.
        add(/[A-Za-z]:/.test(word?.value ?? "") ? `\\${next ?? ""}` : (next ?? ""));
        i += 2;
      }
    } else if (ps && c === "`") {
      if (next === "\n" || next === "\r") i += next === "\r" ? 3 : 2;
      else {
        add(next ?? "");
        i += 2;
      }
    } else if (!ps && c === "`") {
      const end = backtickEnd(i + 1);
      substitute(backtickBody(i + 1, end));
      add("$()");
      i = end + 1;
    } else if ((c === "$" || (!ps && (c === "<" || c === ">")) || (ps && c === "@")) && next === "(") {
      const end = closing(i + 2);
      substitute(line.slice(i + 2, end));
      add("$()");
      i = end + 1;
    } else if (!ps && c === "$" && next === "'") {
      // $'...' with escapes such as \x2e
      let end = i + 2;
      while (end < line.length && line[end] !== "'") end += line[end] === "\\" ? 2 : 1;
      add(unescapeAnsi(line.slice(i + 2, end)));
      word.quoted = true;
      i = end + 1;
    } else if (ps && c === "<" && next === "#") {
      const end = line.indexOf("#>", i + 2);
      i = end === -1 ? line.length : end + 2;
    } else if (c === "#" && !word) {
      const end = line.indexOf("\n", i);
      i = end === -1 ? line.length : end;
    } else if (c === " " || c === "\t" || c === "\r" || (ps && c === ",")) {
      endWord();
      if (c === ",") comma = true;
      i++;
    } else if (c === "\n") {
      endCommand();
      i++;
      // The bodies of "<<" blocks start on the line after the command.
      while (pending.length) {
        const doc = pending.shift();
        const lines = [];
        const start = i;
        let closed = false;
        while (i < line.length) {
          let end = line.indexOf("\n", i);
          if (end === -1) end = line.length;
          const text = line.slice(i, end).replace(/\r$/, "");
          i = end + 1;
          if ((doc.strip ? text.replace(/^\t+/, "") : text) === doc.tag) {
            closed = true;
            break;
          }
          lines.push(text);
        }
        const body = lines.join("\n");
        // No closing line: read what follows as commands too, rather than lose it.
        if (!closed) i = start;
        doc.command.heredocs.push(body);
        if (!doc.quoted) for (const m of body.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) substitute(m[1] ?? m[2], doc.command);
      }
    } else if (!ps && c === "<" && next === "<" && line[i + 2] !== "<" && i >= arithmeticEnd) {
      endWord();
      const m = line.slice(i).match(/^<<(-?)[ \t]*(\\?)(['"]?)([A-Za-z0-9_.-]+)\3/);
      if (!m) {
        i += 2;
        continue;
      }
      pending.push({ strip: m[1] === "-", quoted: Boolean(m[2] || m[3]), tag: m[4], command });
      command.heredocs.length ||= 0;
      i += m[0].length;
    } else if (c === "<") {
      endWord();
      redirect = line.startsWith("<<<", i) ? "<<<" : "<";
      i += redirect.length;
    } else if (c === ">" || (c === "&" && next === ">")) {
      // "2>" is a file descriptor, not an argument.
      if (word && !word.quoted && /^(\d|\*)$/.test(word.value)) word = null;
      endWord();
      redirect = ">";
      i += c === "&" ? 2 : 1;
      if (line[i] === ">" || line[i] === "|") i++;
      if (line[i] === "&") {
        i++;
        while (/[\d-]/.test(line[i] ?? "")) i++;
        redirect = null;
      }
    } else if (c === "|") {
      const or = next === "|";
      endCommand(!or);
      i += or || next === "&" ? 2 : 1;
    } else if (c === "&" || c === ";") {
      // PowerShell's "&" before a command is the call operator.
      if (ps && c === "&" && next !== "&") endWord();
      else endCommand();
      i += next === c ? 2 : 1;
    } else if (c === "(" || c === ")") {
      if (ps && c === "(") {
        const end = closing(i + 1);
        endWord();
        // Which command the parentheses belong to: "Write-Host ('x')" or "ReadAllText('x')".
        for (const inner of substitute(line.slice(i + 1, end))) inner.outer ??= command.words;
        command.words.push({ value: "$()", quoted: false });
        i = end + 1;
      } else {
        // In ((x << 4)) the "<<" is arithmetic, not a here-document.
        if (c === "(" && next === "(" && line.indexOf("))", i + 2) !== -1) arithmeticEnd = line.indexOf("))", i + 2);
        endCommand();
        // Marks the edges of a subshell, where a "cd" stops counting.
        commands.push({ ...newCommand(captured), group: c });
        i++;
      }
    } else if (ps && c === "{" && command.words.length && !(word && word.value.endsWith("$"))) {
      // A script block given to a command: the pipeline carries on after it.
      const end = closing(i + 1, "{", "}");
      endWord();
      nest(line.slice(i + 1, end), captured, command);
      command.words.push({ value: "{}", quoted: false });
      i = end + 1;
    } else if (ps && (c === "{" || c === "}") && !(word && word.value.endsWith("$"))) {
      endCommand(false);
      i++;
    } else {
      add(c);
      i++;
    }
  }
  endCommand();
  return commands.concat(nested);
}

function newCommand(captured) {
  return { words: [], reads: [], pipedFrom: null, pipedTo: null, captured, heredocs: [] };
}

function unescapeAnsi(text) {
  const simple = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"' };
  return text.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|[0-7]{1,3}|.)/g, (m, e) => {
    if (e[0] === "x" || e[0] === "u") return String.fromCharCode(parseInt(e.slice(1), 16));
    if (/^[0-7]+$/.test(e)) return String.fromCharCode(parseInt(e, 8));
    return simple[e] ?? m;
  });
}
