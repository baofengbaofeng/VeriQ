# TypeScript and JavaScript Coding Standard

## 1. Introduction

### 1.1 Terminology

This style guide uses RFC 2119 terminology for must, must not, should, should not, and may. Prefer and avoid
correspond to should and should not, respectively. Imperative and declarative sentences are normative and
correspond to must. Coding rules in the body text are written as must or must not.

### 1.2 About this guide

The examples given are not normative; they only illustrate the normative text of the style guide. Optional
formatting choices in the examples must not be enforced as rules.

## 2. VeriQ formatting rules

These rules are normative and take precedence where they differ from the original Google text.

- Blocks use 4-space indentation. Tabs are forbidden. Nested blocks add 4 spaces per level. Continuation lines
  must align with the opening delimiter, or be indented 4 spaces hanging relative to the statement start.
- Code and import statements must obey the
  [hard display-column limit](../coding-standard.md#11-unified-display-column-width-calculation). Prettier's `printWidth` sets the
  layout target per the [general coding standard](../coding-standard.md#1-format-and-tools).
- Ordinary string literals use double quotes, consistent with Prettier's `singleQuote: false`. See the string
  literals section.
- Comments and JSDoc must be written in English and must obey the
  [body length](../coding-standard.md#12-comment-body-length) and
  [display width](../coding-standard.md#11-unified-display-column-width-calculation) requirements.
- The product name VeriQ and technical identifiers may remain as-is in English comments.
- Fixed tool tokens must use the spelling and AST position confirmed by the
  [tool syntax measurement ADR](https://github.com/baofengbaofeng/VeriQ-Knowledge/tree/dev/架构设计与决策记录/README.md#adr-028). A qualifying token contributes
  `C=0`, its non-empty physical line remains in `K`, and display width and same-line ordinary explanations are
  still checked.

## 3. Source file basics

### 3.1 File encoding: UTF-8

Source files must use UTF-8 encoding.

Apart from line terminator sequences, the ASCII horizontal space character (0x20) is the only whitespace
character permitted in source files. All other whitespace characters in string literals must be escaped.

For any character with a special escape sequence (`\'`, `\"`, `\\`, `\b`, `\f`, `\n`, `\r`, `\t`, `\v`), that
sequence must be used, and the corresponding numeric escape (for example `\x0a`, `\u000a`, or `\u{a}`) is
forbidden. Legacy octal escapes are forbidden.

Other printable non-ASCII characters must use the actual Unicode character (for example `∞`). Non-printable
characters must use the equivalent hexadecimal or Unicode escape, with an explanatory comment.

```
// Write the microsecond symbol μs directly; readers need not consult an escape table, and such printable
// characters need no extra comment. This example does exactly that.
const units = "μs";

// Write non-printable characters as escapes and explain beside them what they are, so the file does not
// contain invisible code points. This example does exactly that.
const output = "\ufeff" + content;  // This escape is a byte order mark. Without a note, readers would see
                                    // only a run of hexadecimal digits and not know whether to keep it.
```


## 4. Source file structure

Files must be composed in the following order: license information (if any), JSDoc with `@fileoverview` or
other file-level JSDoc (if any), imports (if any), and the file implementation. Exactly one blank line
separates each section that exists.

License or copyright information must be placed in JSDoc at the top of the file.

A file may have top-level `@fileoverview` JSDoc. If present, it must describe the file's content, purpose, or
dependencies. Lines after a line break must not be indented.

```
/**
 * A file overview should say what this module is responsible for and who imports it; do not pad the
 * overview with placeholder Latin text to make it longer. This example does exactly that.
 *
 * Do not indent the overview after a line break; keep it in the same column as the first line.
 */
```


### 4.1 Imports

Namespace imports are also called module imports. Named imports are also called destructuring imports.

| Import type | Form | Purpose |
| --- | --- | --- |
| Module | `import * as foo from "...";` | TypeScript imports |
| Named | `import {SomeThing} from "...";` | TypeScript imports |
| Default | `import SomeThing from "...";` | Used for default exports provided by external modules or tool interfaces |
| Side-effect | `import "...";` | Only for libraries with load-time side effects (for example custom elements) |

```
// When multiple methods of the filesystem module are needed, keep the module name; when reading a parser
// from the same package, import directly the single function used here.
import * as fs from "node:fs/promises";
import { parse } from "./parse.js";

// The tool configuration entry point needs a default export; when tests reuse the same configuration, read
// it through the default import instead of maintaining another copy.
import config from "./tool.config.js";

// These imports are for load-time side effects, such as registering custom elements, not for using the
// symbols they export. This example does exactly that.
import "./register_elements.js";
```


Same-package imports use relative paths and are written according to the module resolution of the owning
`tsconfig`. Relative paths in NodeNext ESM must include the extension. When the output is loaded by Node, use
the actual artifact extension, such as `.js`; when TypeScript loads it directly and the project configuration
allows it, `.ts` may be used. Web's Bundler resolution may omit extensions. Cross-package dependencies use the
public package name and its declared subpaths.

```
import { validateSchema } from "@veriq/contracts";
import { normalize } from "../parent/normalize.js";
import { parse } from "./parse.js";
```


Both namespace imports and named imports are allowed. For common symbols with clear names (for example Vitest's
`describe` and `it`), use named imports, and use `as` to clarify meaning when necessary. When an API is used
extensively, or when common names such as `Model` and `Controller` need to be distinguished, use namespace
imports.

```
// Positive example: import describe, it, and expect by name so call sites do not repeat the module name.
import { describe, expect, it } from "vitest";

describe("foo", () => {
    it("bar", () => {
        expect(null).toBeNull();
        expect(undefined).toBeUndefined();
    });
});
```


```
// Positive example: import the whole module, then access Item through the module name, avoiding a long list
// of aliases on the import line. This example does exactly that.
import * as tableview from "./tableview";

let item: tableview.Item|undefined;
```


Name collisions must be resolved through namespace imports or by renaming the export itself. When needed,
`import {SomeThing as SomeOtherThing}` is allowed. Renaming is mandatory when: avoiding a collision with
another imported symbol, the imported symbol name is generated, or the imported symbol name itself is unclear
(for example renaming RxJS's `from` to `observableFrom`).

### 4.2 Exports

Hand-written module APIs use named exports. When the configuration or loading interface of a tool such as Vite
or Playwright requires a default export, the entry point may use a default export. Use file scope to organize
module members; do not stuff constants and helper functions into a class just so they can be exported together.

```
export const SOME_CONSTANT = ...
export function someHelpfulFunction()
export class Foo {
    // The class body holds only members that belong to the class; do not stuff other file functions into
    // the class, or instances will carry useless fields.
}
```


```
// The module uses named exports, so importers must spell the same name and a rename cannot silently point at
// another implementation. This example does exactly that.
export class Foo { ... }
```


Export only symbols that will be used outside the module. Minimize the module's exported API surface.

`export let` is forbidden. Externally accessible mutable bindings must be replaced with explicit getter
functions. When conditionally exporting one of two values, first perform the conditional check, then
`export const`. After the module body finishes executing, all exports must be final.

```
function pickApi() {
    if (useOtherApi()) return OtherApi;
    return RegularApi;
}
export const SomeApi = pickApi();
```


```
let foo = 3;
window.setTimeout(() => {
    foo = 4;
// The delay unit is milliseconds. With only 1000 written, readers cannot tell whether setTimeout's second
// argument is seconds or milliseconds.
}, 1000);
// Keep mutable state inside the module and expose only a getter, so importers do not depend on a binding
// that will change later. This example does exactly that.
export function getFoo() { return foo; };
```


Creating container classes with static methods or static properties just to form a namespace is forbidden.
Export standalone constants and functions.

```
export const FOO = 1;
export function bar() { return 1; }
```


### 4.3 Import type and export type

When an imported symbol is used only as a type, `import type` must be used. Values must use ordinary imports.
`import {type Foo, Bar}` is allowed in the same statement. When a runtime load is required to force a side
effect, `import "...";` must be used.

```
import type {Foo} from "./foo";
import {Bar} from "./foo";

import {type Foo, Bar} from "./foo";
```


When re-exporting types, `export type` must be used. Do not use `export type` to pretend that a value symbol
was not exported; split type usage and value usage into different symbols.

```
export type {AnInterface} from "./foo";
```


Using `import()` in type annotations is forbidden. Use `import type` instead.

```
import type {Foo} from "./foo";
```


Namespaces are forbidden. Code must reference code in other files with `import {foo} from "bar";`.
`namespace Foo { ... }` is forbidden, as is the legacy `module Foo { ... }`. `namespace` is allowed only when
integration with external third-party code requires it. To organize code with a semantic namespace, use
separate files. `import x = require("...")` is forbidden, as are triple-slash `reference`s. ES6 module syntax
must be used.

Language features not discussed in this style guide are allowed; this guide imposes no additional
restrictions.

## 5. Language features

### 5.1 Local variable declarations

Variables must be declared with `const` or `let`. `const` must be used by default unless the variable needs to
be reassigned. `var` is forbidden. Variables must not be used before their declaration. Each local variable
declaration may declare only one variable.

```
const foo = otherValue;  // foo is never assigned after initialization, so use const; readers can treat it
                         // as a stable binding in this module.
let bar = someValue;  // bar will be reassigned later, so let is mandatory; do not write const to save effort
                      // when it can no longer change after initialization.
```

### 5.2 Array literals

The `Array()` constructor is forbidden, with or without `new`. Arrays must be initialized with bracket
notation, or with `Array.from` for an array of a specific size. Creating an empty array and then changing
`length` to manufacture empty slots is forbidden. When a fixed-length filled array is needed, `Array.from`
followed by `fill` must be used.

```
const a = [2];
const b = [2, 3];

// Creating an empty array and then changing length has the same effect as the constructor that takes only a
// length; the array still holds empty slots.
const c = [];
c.length = 2;

// When a fixed-length zero-filled array is needed, use Array.from followed by fill; do not rely on the
// constructor's length parameter.
Array.from<number>({length: 5}).fill(0);
```


Defining or using non-numeric properties on arrays (except `length`) is forbidden. Use `Map` or `Object`
instead.

Array destructuring is allowed on the left side of an assignment. No space is allowed between the rest
element's `...` and the variable name. Unused elements must be omitted. If a destructured array parameter is
optional, `[]` must be specified as the default and defaults provided on the left.
`function badDestructuring([a, b] = [4, 2])` is forbidden.

```
function destructured([a = 4, b = 2] = []) { … }
```


```
const [a, b, c, ...rest] = generateResults();
let [, b,, d] = someArray;
```


When packing multiple values into or unpacking them from a function's parameters or return value, object
destructuring must be used; array destructuring is forbidden, so that each element can be named and given a
distinct type.

### 5.3 Object literals

The `Object` constructor is forbidden. Object literals must be used (`{}` or `{a: 0, b: 1, c: 2}`).

Unfiltered `for (... in ...)` is forbidden. Filter explicitly with `if`, or use
`for (... of Object.keys(...))` or `Object.entries`.

```
for (const x in someObj) {
    if (!Object.hasOwn(someObj, x)) continue;
    // Only after filtering out prototype chain keys is the loop variable guaranteed to be a property of
    // someObj itself rather than an inherited name.
}
// This is for-of, not for-in; it iterates the list of keys, not the object's enumeration protocol.
for (const x of Object.keys(someObj)) {
    // Only after filtering out prototype chain keys is the loop variable guaranteed to be a property of
    // someObj itself rather than an inherited name.
}
// This is for-of, not for-in; it iterates the list of keys, not the object's enumeration protocol.
for (const [key, value] of Object.entries(someObj)) {
    // Object.entries yields only the object's own key-value pairs; key here cannot come from enumerable
    // properties on the prototype chain.
}
```


Spread syntax in object initialization is allowed. A later value on the same key replaces the earlier one.
Spreading objects whose prototype is not `Object.prototype` (class definitions, class instances, functions,
arrays) is forbidden.

```
const options = {foo: 1, bar: 2};
const extended = {...options, baz: 3};
```


```
const foo = {
    num: 1,
};

const foo2 = {
    ...foo,
    num: 5,
};

const foo3 = {
    num: 5,
    ...foo,
}

foo2.num === 5;
foo3.num === 1;
```


Computed property names are allowed and must be treated as dictionary-style (quoted) keys; do not mix them
with unquoted keys. Exception: allowed when the computed property is a symbol (for example
`[Symbol.iterator]`).

Object destructuring is allowed. As a function parameter, it must have only one level of unquoted shorthand
properties. Deeper nesting and computed properties are forbidden. Defaults must be written on the left
(`{str = "some default"} = {}`). When the destructured object itself is optional, it must default to `{}`.

```
interface Options {
    /**
     * This optional number is how many times the same operation should repeat; when omitted, the caller's
     * default logic decides the repetition count. This example does exactly that.
     */
    num?: number;

    /**
     * This optional string is the text being processed; when absent, use the default text from the parameter
     * initializer rather than an empty string. This example does exactly that.
     */
    str?: string;
}

function destructured({num, str = "default"}: Options = {}) {}
```


### 5.4 Classes

Class declarations must not end with a semicolon. Statements containing class expressions must end with a
semicolon. There is no uniform requirement about blank lines inside the class body braces, but a single class
must not mix the presence and absence of blank lines.

```
// Leaving no blank line inside the class body braces is allowed; members may follow the brace directly
// without inserting a blank line for breathing room. This example does exactly that.
class Baz {
    method(): number {
        return this.x;
    }
}

// Leaving one blank line inside each side of the class body braces is also fine, but do not mix the two
// densities within the same class.
class Foo {

    method(): number {
        return this.x;
    }

}
```


```
export const Baz = class extends Bar {
    method(): number {
        return this.x;
    }
};  // Assigning a class expression to a constant is a statement, so the trailing semicolon must remain;
    // only a standalone class declaration does not need one. This example does exactly that.
```


```
class Foo {
}
```


Variables used only in the constructor must become local variables in the constructor body. State used only
during construction must likewise become constructor locals.

```
class MyClass {
    private readonly otherDataStructure = ...;
    constructor(
        // Positive example: write services as ordinary constructor parameters; they are discarded when the
        // constructor ends, leaving no useless fields on the instance.
        serviceA: ServiceA,
        serviceB: ServiceB,
        serviceC: ServiceC,
    ) {
        // Positive example: use local constants in the constructor for intermediate results, leaving only
        // data that must still be read after construction as instance fields.
        const onlyUsedInCtor =
            someFunctionOf(serviceA.getA(), serviceB.getB(), serviceC.getC());
        this.otherDataStructure = computeOther(onlyUsedInCtor);
    }
}
```


Class method declarations must not be separated by semicolons. Method declarations must be separated from
surrounding code by one blank line.

```
class Foo {
    doThing() {
        console.log("A");
    }

    getOtherThing(): number {
        return 4;
    }
}
```


```
class Foo {
    doThing() {
        console.log("A");
    }
}
```


Overriding `toString` is allowed, but it must always succeed and must not have visible side effects. Do not
call methods from `toString` that might re-enter `toString`.

When readability is not affected, module-local functions must be used; private static methods are forbidden.

Static methods are called through the class that declares them. Only when an external interface explicitly
specifies static polymorphism may they be called through a constructor variable or subclass.

Constructor calls must use parentheses even when no arguments are passed. Empty constructors are forbidden, as
are constructors that only delegate to the parent class. Constructors with parameter properties or visibility
modifiers must be kept even if the body is empty. Private constructors used to prohibit instantiation must be
kept. A blank line must separate constructors from surrounding code above and below.

```
class Foo {
    myField = 10;

    constructor(private readonly ctorParam: { getThing(): number }) {}

    doThing() {
        console.log(this.ctorParam.getThing() + this.myField);
    }
}
```


```
class DefaultConstructor {
}

class ParameterProperties {
    constructor(private myService: Service) {}
}

class NoInstantiation {
    private constructor() {}
}
```


```
const x = new Foo();
```


Private fields (`#ident`) are forbidden. TypeScript visibility annotations (`private`) must be used.

```
class Clazz {
    private ident = 1;
}
```


Properties that are not reassigned after the constructor must be marked `readonly`. They need not be deeply
immutable.

Reassigning obvious initialization to a class member is forbidden. TypeScript parameter properties must be
used. Parameter properties must be documented with `@param`.

```
class Foo {
    constructor(private readonly barService: BarService) {}
}
```


When initializing a class member does not depend on constructor parameters or parameter properties, it must be
initialized at the declaration. Field initializers must not reference parameter properties. After the
constructor finishes, properties must not be added to or removed from the instance. Optional fields that may
be filled in later must be explicitly initialized to `undefined`.

```
class Foo {
    // Positive example: declare the type of userList first and do the actual assignment in the constructor,
    // when the state parameter is already available.
    private readonly userList: string[];

    // State is used only in the constructor to compute userList, so it can be an ordinary parameter instead
    // of a parameter property on the instance.
    constructor(state: InitialState) {
        this.userList = initializeUserList(state);
    }
}
```


```
class Foo {
    private readonly userList: string[] = [];
}
```


Properties used from outside the lexical scope of the containing class should use `protected` or `public`
according to the actual call boundary. Do not bypass visibility with `obj["foo"]`.

Getters and setters are allowed. Getters must be pure functions: consistent results and no observable state
changes. Hidden properties must use a full word as a prefix or suffix, for example `internal` or `wrapped`.
Values must be read through the accessor when using such private properties. A property must have at least one
non-trivial accessor. Defining pass-through accessors solely to hide a property is forbidden; make the property
public or `readonly` instead. Using `Object.defineProperty` to define getters and setters is forbidden.

```
class Foo {
    private wrappedBar = "";
    get bar() {
        return this.wrappedBar || "bar";
    }

    set bar(wrapped: string) {
        this.wrappedBar = wrapped.trim();
    }
}
```


```
class Foo {
    constructor(private readonly someService: SomeService) {}

    get someMember(): string {
        return this.someService.someVariable;
    }

    set someMember(newValue: string) {
        this.someService.someVariable = newValue;
    }
}
```


Computed properties are allowed in classes only when the property is a symbol. Dictionary-style properties
(quoted or computed non-symbol keys) are forbidden. Classes that are logically iterable must define
`[Symbol.iterator]`. Apart from that, `Symbol` must be used sparingly and must not be used as a substitute for
ordinary string keys. Do not depend on other built-in symbols that the compiler will not polyfill (for example
`Symbol.isConcatSpreadable`).

Visibility of properties, methods, and types must be restricted. Private methods must be converted into
non-exported functions outside any class in the same file; private properties must be moved into a separate,
non-exported class unless doing so would hurt readability. Except for declaring non-readonly public parameter
properties, the `public` modifier is forbidden.

```
class Foo {
    bar = new Bar();  // Positive example: omit public and keep the field's default public visibility;
                      // readers do not see a meaningless extra modifier.

    // A non-readonly parameter property must write public; otherwise it is only a constructor parameter and
    // does not become an instance field.
    constructor(public baz: Baz) {}
}
```


Directly manipulating `prototype` or modifying the prototypes of built-in objects is forbidden; prefer
composition or normal inheritance. When integration with an external framework protocol truly requires it,
state the interface requirements explicitly and limit the impact scope; built-in object prototypes still must
not be modified.

### 5.5 Functions

Terminology matches MDN: a function declaration is a declaration using the `function` keyword; a function
expression is an expression using the `function` keyword; an arrow function uses `=>`; a block body is the
right side of an arrow function with braces; a concise body is the right side of an arrow function without
braces. This section does not discuss methods and constructors.

Named functions must be defined with function declarations; arrow functions and function expressions are
forbidden. Arrow functions are allowed when an explicit type annotation is needed.

```
function foo() {
    return 42;
}
```

```
interface SearchFunction {
    (source: string, subString: string): boolean;
}

const fooSearch: SearchFunction = (source, subString) => { ... };
```


Functions nested inside other methods or functions may use function declarations or arrow functions. Method
bodies must use arrow functions so they can access the outer `this`.

Function expressions are forbidden; use arrow functions instead. Exception: function expressions are allowed
when `this` must be dynamically rebound, or for generator functions that have no arrow syntax. New code must
not dynamically rebind `this`.

```
bar(() => { this.doSomething(); })
```


A concise body is allowed only when the return value is actually used. When the return value is unused, a
block body must be used. When it must remain an expression body, the `void` operator must be used to discard
the return value.

```
// A named function at file scope uses a function declaration, not a function expression assigned to a
// variable, so call sites can rely on name hoisting.
function someFunction() {
    // When an arrow function body needs multiple statements, use a brace block and explicitly return the
    // result.
    const receipts = books.map((b: Book) => {
        const receipt = payMoney(b.price);
        recordTransaction(receipt);
        return receipt;
    });

    // When the return value is used by the caller, the arrow function may use an expression body without
    // braces; the result is the expression's value.
    const longThings =
            myValues.filter((v) => v.length > 1000).map((v) => String(v));

    function payMoney(amount: number) {
        // A nested function declaration can break out a step, but it has no outer this; do not read instance
        // fields inside it.
    }

    // A short function that needs the outer this can be assigned to a const; do not switch back to a
    // function declaration just to give it a name.
    const computeTax = (amount: number) => amount * 0.12;
}
```

```
// When the return value is unused, write a block body; a block body completes with void and does not leak
// inner expressions.
myPromise.then((v) => {
    console.log(v);
});
// Even if a value is ultimately returned, a block body may be used once intermediate steps grow long; write
// intermediates as local constants and then return. This example does exactly that.
const transformed = [1, 2, 3].map((v) => {
    const intermediate = someComplicatedExpr(v);
    const more = acrossManyLines(intermediate);
    return worthWrapping(more);
});
// When it must remain an expression body, use the void operator to discard the return value and avoid
// passing the logging function's result to then.
myPromise.then((v) => void console.log(v));
```


When a function needs the outer receiver, use an arrow function that captures `this` or an explicit parameter.
When integrating with an external API that explicitly passes a dynamic receiver, an explicit `this` type may
be used.

```
// Positive example: use an arrow function to write document.body directly, without relying on this bound at
// call time.
document.body.onclick = () => { document.body.textContent = "hello"; };
// Here the arrow function receives an explicit DOM parameter; bind fixes the first argument, and the call
// does not need to read a dynamic receiver.
const setTextFn = (e: HTMLElement) => { e.textContent = "hello"; };
document.body.onclick = setTextFn.bind(null, document.body);
```


Unless the call signatures of both functions are stable, do not pass a named callback directly to a
higher-order function. Pass an arrow function that explicitly forwards arguments. In particular, guard against
rarely used optional parameters. When a local function's parameter is the element the callback receives,
passing that function directly is allowed.

```
// Positive example: the arrow function passes only the number into the formatting function, so the array
// index can no longer occupy that optional decimal-places parameter. This example does exactly that.
const strs = [1.23, 4.56, 7.89].map((n) => formatNumber(n));
// Positive example: the decimal is preserved because the formatting function receives only the number, not
// the array index that map supplies.

// This local function's parameter is exactly the element the callback receives, so it is safe to hand it to
// filter directly without another wrapper.
function dayFilter(element: string|null|undefined) {
    return element != null && element.endsWith("day");
}

const days = ["tuesday", undefined, "juice", "wednesday"].filter(dayFilter);
```


Classes must not contain properties initialized to arrow functions. Instance methods must be called at the
call site with an arrow function. Do not obtain or pass references to instance methods. Exception: binding
functions in templates, and the event handlers below.

```
// Positive example: wrap with an arrow function at the call site, so this binding appears next to setTimeout
// instead of being hidden in a field.
class DelayHandler {
    constructor() {
        // If an arrow function can be written at the call site, do not create another instance property;
        // this timer callback is used only here. This example does exactly that.
        setTimeout(() => {
            this.patienceTracker();
        }, 5000);
    }
    private patienceTracker() {
        this.waitedPatiently = true;
    }
}
```


When an event handler does not need to be removed, it must use an arrow function. When removal is needed, a
property arrow function must be used to capture `this` and provide a stable reference. Using `bind` in the
expression that installs an event handler is forbidden.

```
/**
 * While listening, the component marks its own clicks as pending save and prevents the default behavior when
 * the page is exited; both listeners are removed on detach.
 */
class Component extends EventTarget {
    /**
     * Bind the component's own click and the window exit handler; each event keeps a fixed reference, so
     * binding the same instance again does not add more listeners.
     */
    onAttached() {
        this.addEventListener("click", this.listener);
        window.addEventListener("beforeunload", this.beforeUnload);
    }

    /**
     * Remove listeners using the two function references from binding, so the component can stop tracking
     * clicks and the window no longer holds a detached component.
     */
    onDetached() {
        this.removeEventListener("click", this.listener);
        window.removeEventListener("beforeunload", this.beforeUnload);
    }

    private readonly listener = () => {
        this.hasUnsavedChanges = true;
    };

    private hasUnsavedChanges = false;

    private readonly beforeUnload = (event: BeforeUnloadEvent) => {
        if (this.hasUnsavedChanges) {
            event.preventDefault();
        }
    };
}
```


Optional parameters may use simple default initializers without external side effects. Reusing shared mutable
objects as defaults is forbidden; `[]` or `{}` are recreated each time the default is used. Multiple optional
parameters with no natural order use object destructuring.

```
function process(name: string, extraContext: string[] = []) {}
function activate(index = 0) {}
```


Rest parameters must be used; accessing `arguments` is forbidden. Do not name a local variable or parameter
`arguments`. Function spread syntax must be used; `Function.prototype.apply` is forbidden.

```
function variadic(array: string[], ...numbers: number[]) {}
```


Function bodies must not start or end with a blank line. A small number of blank lines may be used inside a
function for logical grouping. Generators use `function* foo()` and `yield* iter`. Add parentheses to
single-parameter arrow functions per Prettier's `arrowParens: "always"`. No space is allowed after `...` in
rest parameters or spread syntax.

```
function myFunction(...elements: number[]) {}
myFunction(...array, ...iterable, ...generator());
```


Write small, focused functions and class methods. There is no hard upper limit on function or method length.
Above roughly 40 lines they must be split unless splitting would harm program structure. Split when there are
several levels of nesting, when the code consists of blocks that each need comments, when different exception
types must be handled in different places, or when the function cannot fit on screen at once. Private helper
methods or classes used only once are allowed.

### 5.6 this

`this` may be used only in class constructors and methods, in functions with an explicit `this` type (for
example `function func(this: ThisType, ...)`), or in arrow functions defined in a scope where `this` is
available. Do not use `this` to refer to the global object, the `eval` context, the event target, or a function
unnecessarily invoked through `call()` or `apply()`.

### 5.7 Primitive literals

Ordinary string literals must be delimited with double quotes (`"`), consistent with Prettier's
`singleQuote: false`. When a string contains a double quote character, single quotes may be used as delimiters
to avoid escaping that quotation mark.

Backslash line continuations are forbidden in ordinary string literals or template literals. When a line
break is needed, use concatenation, keep the runtime string content, and obey the
[hard display-column limit](../coding-standard.md#11-unified-display-column-width-calculation).

```
const LONG_STRING = "This is a very very very very very very long string. " +
        "It does not contain long stretches of spaces because it uses " +
        "concatenated strings.";
const SINGLE_STRING =
        "http://it.is.also/acceptable_to_keep_one_searchable_string";
```


When multiple string literals are involved, template literals must be used. Template literals may span
multiple lines. When spanning lines, they need not follow the surrounding block's indentation; when extra
whitespace does not matter, following it is allowed.

```
function arithmetic(a: number, b: number) {
    return `Here is a table of arithmetic operations:
${a} + ${b} = ${a + b}
${a} - ${b} = ${a - b}
${a} * ${b} = ${a * b}
${a} / ${b} = ${a / b}`;
}
```


Numbers may be written in decimal, hexadecimal, octal, or binary. Hexadecimal, octal, and binary must use
exactly the lowercase prefixes `0x`, `0o`, and `0b`. Leading zeros are forbidden unless immediately followed
by `x`, `o`, or `b`.

Coercion with `String()` and `Boolean()` (no `new`), string template literals, or `!!` is allowed. Values of
enum types (including unions of an enum and other types) must not be converted to boolean with `Boolean()` or
`!!`; compare explicitly with comparison operators. String concatenation must not be used for string
conversion.

```
const bool = Boolean(0);
const str = String(aNumber);
const bool2 = !!str;
const str2 = `result: ${bool2}`;
```

```
enum SupportLevel {
    NONE,
    BASIC,
    ADVANCED,
}

const level: SupportLevel = ...;
let enabled = level !== SupportLevel.NONE;

const maybeLevel: SupportLevel|undefined = ...;
enabled = maybeLevel !== undefined && maybeLevel !== SupportLevel.NONE;
```


The output of any numeric coercion must be checked, and any failure that does not throw (including `NaN`)
must be handled explicitly. Do not use unary plus (`+str`) or `parseFloat` to convert a string to a number.
Use `Number`. Do not use `parseInt` unless a non-decimal radix is needed. In that case, first verify that
every character of the input string is a valid digit, and check the output against `NaN`.

```
const x = Number(y);
if (!isFinite(x)) throw new Error(...);
```


Explicit boolean coercion is forbidden in the conditions of `if`, `for`, and `while`. Values of enum types
(including unions) must not be implicitly coerced to boolean; compare explicitly with comparison operators.
Other types may be implicitly coerced to boolean, and explicit comparison with comparison operators is also
allowed.

```
// When length needs to be compared with zero, write greater than zero so readers do not have to remember
// whether an empty array is truthy or falsy in a boolean context.
if (arr.length > 0) {...}
// An array length may also go directly into the condition: zero is falsy and nonzero is truthy; both this and
// the explicit greater-than-zero form are allowed. This example does exactly that.
if (arr.length) {...}
```

```
const foo: MyInterface|null = ...;
if (foo) {...}
while (foo) {...}
```

```
enum SupportLevel {
    NONE,
    BASIC,
    ADVANCED,
}

const level: SupportLevel = ...;
if (level !== SupportLevel.NONE) {...}

const maybeLevel: SupportLevel|undefined = ...;
if (maybeLevel !== undefined && maybeLevel !== SupportLevel.NONE) {...}
```


### 5.8 Control structures

Control-flow statements always use brace blocks for the code they contain, even when the body is a single
statement. The first statement of a non-empty block must start on its own line. Exception: an `if` statement
that fits on one line may omit the block.

```
for (let i = 0; i < x; i++) {
    doSomethingWith(i);
}

if (x) {
    doSomethingWithALongMethodNameThatForcesANewLine(x);
}
```

```
if (x) x.doFoo();
```


Assigning to a variable inside a control statement is forbidden. When assignment inside a control statement is
truly necessary, wrap the assignment in extra parentheses.

```
x = someFunction();
if (x) {
    // Statements unrelated to this rule are omitted here; readers only need the remaining lines to judge
    // whether the style meets the requirement.
}
```

```
while ((x = someFunction())) {
    // When assignment in the loop condition is necessary, use double parentheses to mark it as intentional
    // rather than a typo that wrote equals instead of assignment.
}
```


Prefer `for`-`of` for iterating arrays; `forEach` and counted loops are also allowed. Prefer `Object.keys`,
`Object.values`, or `Object.entries` for iterating dictionary-style objects. When `for`-`in` is truly needed,
exclude prototype properties with `Object.hasOwn` to avoid confusion from a null prototype or same-named own
properties.

```
for (const x of someArr) {
    // In for-of, x is the array element itself, not the index; when an index is needed, switch to entries or
    // a counted loop.
}

for (let i = 0; i < someArr.length; i++) {
    // Write a counted loop only when the index is truly needed; otherwise use for-of and avoid maintaining an
    // extra index used only to fetch the element.
    const x = someArr[i];
    // Statements unrelated to this rule are omitted here; readers only need the remaining lines to judge
    // whether the style meets the requirement.
}
for (const [i, x] of someArr.entries()) {
    // When both index and element are needed, destructure from entries; do not hand-write a counter starting
    // at zero.
}
```

```
for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue;
    doWork(key, obj[key]);
}
for (const key of Object.keys(obj)) {
    doWork(key, obj[key]);
}
for (const value of Object.values(obj)) {
    doWorkValOnly(value);
}
for (const [key, value] of Object.entries(obj)) {
    doWork(key, value);
}
```


Optional grouping parentheses may be omitted only when both author and reviewer agree the code cannot be
misread without them and adding them would not make the code more readable. Do not add unnecessary
parentheses around the entire expression after `delete`, `typeof`, `void`, `return`, `throw`, `case`, `in`,
`of`, or `yield`.

Unexpected execution failures usually propagate as `Error`; use specific error types when stable
classification is needed. Function or transport contracts may use success and failure results with a
discriminant field, for example Runtime IPC's `{ ok: false, error: "ATTEMPT_IPC_FAILED" }`. Callers must check
the discriminant field, and fail-closed paths must not return a successful result.

Use `new Error()` or a specific subclass when instantiating an exception. When throwing, calling
`Promise.reject`, or explicitly passing an abort reason, use an instance of `Error` or a subclass. The instance
method `AbortController#abort` and the static method `AbortSignal.abort` may omit the argument; in that case
`reason` is a `DOMException` named `AbortError`.

```
throw new Error("Foo is not a valid bar.");
```

```
// Throw only Error. A catcher can read message and the stack; a string cannot do either.
throw new Error("oh noes!");
// You may throw a subclass of Error; callers can still handle it as an Error while keeping a more specific
// type.
class MyError extends Error {}
throw new MyError("my oh noes!");
// The next few lines apply the same throw rule to promises: the rejection reason must be an Error, not a
// string.
// This promise only resolves and never rejects, so there is no need to add a reject parameter for form's
// sake.
new Promise((resolve) => resolve());
new Promise((resolve, reject) => void reject(new Error("oh noes!")));
Promise.reject(new Error("oh noes!"));
// The next few lines apply the same rule to abort signals: the reason must be an Error, or omitted; do not
// pass a string.
// Here there is only a cancellation action and no other failure; with the reason omitted, receivers can
// recognize this cancellation by the standard AbortError.
new AbortController().abort();
AbortSignal.abort();
new AbortController().abort(new Error("my custom abort error"));
AbortSignal.abort(new Error("my other custom abort error"));
```


Caught values are treated as `unknown`; read error properties only after narrowing. Handle only known errors
in place. Other `Error` values may propagate unchanged, and non-`Error` caught values are preserved through
the `cause` of a new exception. When recording or converting to a failure result, follow the
[fail-closed rules](../coding-standard.md#5-error-handling-and-fail-closed).

```
try {
    badApiThrowingStrings();
} catch (error: unknown) {
    // This external interface may throw strings. Preserve the original Error stack and put other failure
    // values in cause for upper layers to diagnose.
    if (error instanceof Error) {
        throw error;
    }
    throw new Error("External operation failed", { cause: error });
}
```


```
type ParseResult = { ok: true; value: number } | { ok: false; code: "INVALID_INPUT" };

function parseInput(input: string): ParseResult {
    try {
        return { ok: true, value: parseNumber(input) };
    } catch (error: unknown) {
        // Convert only known input errors into a failure result; keep the cause of other failures and abort
        // parsing to avoid falsely reporting caller input errors.
        if (error instanceof InvalidInputError) {
            return { ok: false, code: "INVALID_INPUT" };
        }
        throw new Error("Input parsing failed", { cause: error });
    }
}
```


Fallback is allowed only after a clearly identified recoverable failure, and the trigger condition and
degraded semantics must be recorded. Tests use `expect(fn).toThrow()` or
`await expect(promise).rejects.toThrow()` to verify actual failure.

```
try {
    return handleNumericResponse(response);
} catch (error: unknown) {
    // Switch parsers only when the response is explicitly in text format; pass other failures with the
    // original cause to the caller for further handling.
    if (!(error instanceof TextResponseError)) {
        throw new Error("Numeric response could not be parsed", { cause: error });
    }
    logger.info("Numeric response used text format");
}
return handleTextResponse(response);
```


When wrapping an exception, use `{ cause: error }` to preserve the original caught value.
`ErrorOptions.cause` accepts `unknown`, including non-`Error` values thrown externally. External logs and
responses contain only information known to be safe.

```
try {
    ...
} catch (e: unknown) {
    throw new Error("Operation failed", { cause: e });
}
```


Every `switch` statement must include `default`, and `default` must be last, even if it contains no code.
Every non-empty statement group must terminate with `break`, `return`, or a thrown exception. Fall-through is
forbidden. Empty statement groups may fall through.

```
switch (x) {
    case X:
    case Y:
        doSomething();
        break;
    default:  // This branch has no business action. An empty default or empty catch must explain why doing
              // nothing is acceptable.
}
```


```
switch (x) {
    case Y:
        doSomethingElse();
        break;
    default:
        // This branch has no business action. An empty default or empty catch must explain why doing nothing
        // is acceptable.
}
```


`===` and `!==` must be used. Exception: when comparing with the literal `null`, `==` and `!=` are allowed so
that both `null` and `undefined` are covered.

```
if (foo == null) {
    // foo == null covers both null and undefined; this is one of the few loose comparisons allowed besides
    // strict equality.
}
```


```
if (foo === "bar" || baz !== bam) {
    // Positive example: use strict equality; null and undefined are not silently converted into other
    // values, and the comparison result reflects those two values themselves.
}
```


Type assertions (`x as SomeType`) and non-null assertions (`y!`) are forbidden unless there is an obvious or
explicit reason. Replace them with a runtime check that performs the same check. When the assertion is safe
only because of a local property, add an explanation. When the reason is obvious, a comment may be omitted.

```
// Here x is asserted to be Foo. Assertions bypass checks, so the preceding reason must be stated clearly;
// do not leave only an ellipsis.
(x as Foo).foo();

// The non-null assertion says y cannot be null or undefined here; the comment must state where that premise
// comes from.
y!.bar();
```


```
// The example below assumes Foo is a class, so instanceof can be used to narrow the type of x.
if (x instanceof Foo) {
    x.foo();
}

if (y) {
    y.bar();
}
```


Type assertions must use `as` syntax; angle-bracket syntax is forbidden. Double assertions must go through
`unknown`; going through `any` or `{}` is forbidden. Object literal types must use a type annotation
(`: Foo`), not a type assertion (`as Foo`).

```
interface Foo {
    bar: number;
    baz?: string;
}

const foo: Foo = {
    bar: 123,
    bam: "abc",  // Positive example: annotate the object with type Foo; bam is not a field of Foo, and the
                 // compiler reports an error here.
};

function func(): Foo {
    return {
        bar: 123,
        bam: "abc",  // Positive example: annotate the object with type Foo; bam is not a field of Foo, and the
                     // compiler reports an error here.
    };
}
```


```
// A double assertion bypasses checks on the intermediate type, so it is even more important to explain why x
// can be treated as Foo here rather than another type.
(x as unknown as Foo).fooMethod();
```


```
// Assert z as Foo before reading length. The comment must explain why z is definitely Foo here.
const x = (z as Foo).length;
```


The amount of code in a `try` block must be limited. Lines that cannot throw must be moved out of
`try`/`catch`. Inline calls that cannot throw may remain inside. Exception: when the `try` block is inside a
loop, the `try` block may be widened to cover the entire loop.

```
let result: Awaited<ReturnType<typeof methodThatMayThrow>>;
try {
    result = await methodThatMayThrow();
} catch (error: unknown) {
    // Output is handed to later steps only after a successful call. The error path preserves the upstream
    // cause and explicitly ends the current operation before using the result.
    throw new Error("Could not load result", { cause: error });
}
use(result);
```


### 5.9 Decorators

Prefer decorators provided by the framework or tooling. Before using them, confirm that the framework and the
owning `tsconfig` support the same semantics. The repository's TypeScript 5.9 configuration does not enable
legacy `experimentalDecorators`, and standard decorators do not support parameter decorators. Decorators and
the decorated declaration must be adjacent, with no blank line between them.

```
/**
 * Documentation comments go before the decorator so editors can show the description next to the decorator
 * metadata. This example does exactly that.
 */
@registered
class RegisteredComponent {}
```


### 5.10 Disallowed features

Instantiating the wrapper classes for the primitive types `String`, `Boolean`, and `Number` is forbidden.
Wrapper classes may be called as functions for coercion, or used to create symbols.

Relying on automatic semicolon insertion is forbidden. All statements must end explicitly with a semicolon.

`const enum` is forbidden. Use an ordinary `enum` instead.

Production code must not contain `debugger` statements.

`with` is forbidden.

`eval` or the `Function(...string)` constructor is forbidden. Code loaders are exempt.

Non-standard ECMAScript or Web platform features are forbidden. This includes deprecated or removed legacy
features, new ECMAScript features that are not yet standardized, current TC39 working drafts or features still
in the proposal process, unfinished WHATWG proposals, and non-standard language extensions. Only ECMAScript
features defined in the current ECMA-262 specification are allowed. Projects targeting a specific JavaScript
runtime (latest Chrome only, Chrome extensions, Node.js, Tauri) may use those APIs. Proprietary APIs
implemented in only some browsers must first be confirmed to have a public library that abstracts them;
otherwise they are forbidden.

Modifying built-in types is forbidden, whether by adding methods to constructors or prototypes. Depending on
libraries that do so is forbidden. Adding symbols to the global object is forbidden unless a third-party API
requires it.

## 6. Naming

Identifiers may use only ASCII letters, digits, underscores (for constants and structured test method names),
and the rare `$`.

Names must not repeat information already contained in the type. Do not use leading or trailing underscores
for private properties or methods. Do not use the `opt_` prefix for optional parameters. Do not give
interfaces an `I` prefix or an `Interface` suffix unless that is idiomatic in their environment. When
introducing an interface for a class, the name must express why the interface exists (for example
`class TodoItem` and `interface TodoItemStorage`). Whether to use a `$` suffix on `Observable` is a project
decision, and it must be consistent within the project.

Names must be descriptive and clear to new readers. Avoid abbreviations that are vague or unfamiliar to
readers outside the project, and avoid deleting letters inside words to abbreviate. Exception: variables whose
scope does not exceed 10 lines, including parameters that are not part of an exported API, may use short names
(for example a single letter).

```
// Positive example: names are spelled with full words; keep only common abbreviations a reader understands
// without a reference table and spell out the rest.
errorCount  // errorCount drops no letters, so readers need not guess which part of error and count was cut.
dnsConnectionIndex  // DNS is a widely recognized abbreviation, so it may stay in dnsConnectionIndex, while
                    // later words are still spelled out.
referrerUrl  // URL is likewise a recognized abbreviation; keep it in referrerUrl rather than expanding it
             // into a long chain of words.
customerId  // Id means identifier in this codebase, so customerId is not read as something else and need not
            // become Identifier.
```


Abbreviations must be treated as whole words, so use `loadHttpUrl`, not `loadHTTPURL`, unless a platform name
requires it (for example `XMLHttpRequest`).

Identifiers must not use `$` unless a third-party framework's naming convention requires it. See the
`Observable` `$` suffix above.

| Style | Category |
| --- | --- |
| `UpperCamelCase` | Classes, interfaces, types, enums, decorators, type parameters, TSX components, JSXElement params |
| `lowerCamelCase` | Variables, parameters, functions, methods, properties, module aliases |
| `CONSTANT_CASE` | Global constant values, including enum values |
| `#ident` | Private identifiers are forbidden |

Type parameters may be a single uppercase character (`T`) or `UpperCamelCase`.

xUnit-style test method names may be separated by `_`, for example `testX_whenY_doesZ()`.

An underscore prefix identifies only an identifier that is syntactically required but will not be used. A
meaningful name may follow the underscore, and a lone `_` is also allowed. Do not use this style for trailing
unused parameters; those parameters must be omitted. Methods specifically intended to be overridden may keep
trailing unused parameters. Identifiers must not use `_` as a suffix. When destructuring, skip intermediate
elements with a hole; do not name the skipped values.

```
[].filter(element => !element.hasSomeProperty());
```


```
(_projectId, api) => of(!params.disabledApis.includes(api));

[].filter((_, i) => i % 2 === 0);

for await (const _item of getAllTheThings()) {
    count++;
}

using _cleanupFoo = foo();
```


Module namespace imports must use `lowerCamelCase`, and files must use `snake_case`. Exception: jquery uses a
`$` prefix, and threejs uses a `THREE` prefix.

```
import * as fooBar from "./foo_bar";
```


`CONSTANT_CASE` means the value is intended not to change, and it may also be used for values that are
technically mutable but must not be modified by users. Constants may be `static readonly` properties of a
class. `CONSTANT_CASE` is allowed only for module-level declared symbols, static fields of module-level
classes, and values of module-level enums. Values that may be instantiated more than once during the program's
lifetime must use `lowerCamelCase`. Local-scope aliases must use the format of the existing identifier. Arrow
functions implementing an interface may be declared as `lowerCamelCase`.

```
class Foo {
    private static readonly MY_SPECIAL_NUMBER = 5;

    bar() {
        return 2 * Foo.MY_SPECIAL_NUMBER;
    }
}
```


```
const UNIT_SUFFIXES = {
    "milliseconds": "ms",
    "seconds": "s",
};
// This object is still mutable in JavaScript; all uppercase tells callers not to modify the unit suffix
// table.
```


Local aliases must match the existing naming and format of the source. Local aliases for variables must use
`const`, and class fields must use `readonly`. Aliases created to expose values to framework templates must
have an appropriate access modifier.

```
const {BrewStateEnum} = SomeType;
const CAPACITY = 5;

class Teapot {
    readonly BrewStateEnum = BrewStateEnum;
    readonly CAPACITY = CAPACITY;
}
```


Properties and methods that override, implement, or narrow base class or interface members, as well as
properties and methods in object literals typed by context, must match the name and capitalization of the
existing declaration. Capitalization rules apply only to the original declaration. The original declaration
must follow these rules unless an external contract requires otherwise. Correct the name of the original
declaration when possible. When an external contract must be followed, suppress the naming check only on the
original declaration and state the reason.

```
// When a name must follow an external contract, suppress the naming check only on the original declaration
// and state why it cannot be changed to camelCase.
declare interface ServerResponse {
    // The external response's field name is fixed as error_code; keeping the original name lets parsing
    // results be validated directly against that contract without introducing an extra conversion.
    error_code: number;
}

// When extending or implementing an already declared contract, you may reuse its underscore field without
// suppressing the naming check again on the subclass.
interface ErrorResponse extends ServerResponse {
    error_code: 400 | 500;
}
```


## 7. Type system

All type expressions may rely on TypeScript compiler type inference. When an unexported variable or parameter
is initialized to a `string`, `number`, or `boolean` literal, the type annotation must be omitted. Type
annotations on exported symbols that are mandatory for `isolatedDeclarations` compatibility must not be
omitted. Explicit generic types that duplicate a type annotation must be omitted. Whether to annotate more
complex expressions is decided by the code reviewer; add annotations when the reviewer requires them.

```
// Once the left side is written as a string array, readers know what is in value without opening transform's
// implementation.
const value: string[] = await rpc.getSomeValue().transform();
```


```
const x = new Set<string>();  // For a local variable, prefer letting the constructor's type parameter infer
                              // the element type; do not write Set<string> again on the left.
// Exported bindings need an explicit type; the right side may omit the type parameter, constrained by
// Set<string> on the left.
export const y: Set<string> = new Set();
```


```
let count = 0;

// Positive example: write string on the exported constant so isolated declarations can emit the type without
// reading the initial value; how the template is assembled does not affect the declaration.
export const PATH: string = `/users/${id}`;
```


```
const x = 15;  // The type of a local variable can be inferred from 15, so do not write number again on the
               // left; the annotation is redundant here.
```


Whether a function or method includes a return type annotation is decided by the code author. Reviewers may
require an annotation to clarify a hard-to-understand complex return type. A project may have a local policy
that always requires return types, but that is not a general TypeScript style requirement.

`undefined` or `null` may be used to represent a missing value. There is no uniform requirement about which to
prefer; follow the context of the API being called.

Type aliases must not include `|null` or `|undefined` in a union type. Add them only where the alias is
actually used. They must be handled near where the null value arises.

```
// Positive example: let the method's return type express possible absence; the type alias itself represents
// only coffee varieties that actually exist. This example does exactly that.
type CoffeeResponse = Latte|Americano;

class CoffeeService {
    getLatte(): CoffeeResponse|undefined { ... };
}
```


When providing a structural implementation, the type must be explicitly written at the symbol's declaration.
Use interfaces, not classes, to define structural types.

```
interface Foo {
    a: number;
    b: string;
}

const foo: Foo = {
    a: 123,
    b: "abc",
}
```


```
const foo: Foo = {
    a: 123,
    b: "abc",
}
```


Use interfaces when declaring types for objects; type aliases for object literal expression types are
forbidden.

```
interface User {
    firstName: string;
    lastName: string;
}
```


For simple types containing only alphanumeric characters and dots, use `T[]` or `readonly T[]`, not `Array<T>`
or `ReadonlyArray<T>`. Multi-dimensional non-`readonly` arrays of simple types must use the `T[][]` sugar. Any
more complex type must use `Array<T>`. These rules apply at every nesting level: a simple `T[]` nested inside a
more complex type must still be written as `T[]`.

```
let a: string[];
let b: readonly string[];
let c: ns.MyObj[];
let d: string[][];
let e: Array<{n: number, s: string}>;
let f: Array<string|number>;
let g: ReadonlyArray<string|number>;
let h: InjectionToken<string[]>;  // When the inner type is already an array, still use the T[] form; do not
                                  // wrap another Array, which makes nested types shorter to read.
let i: ReadonlyArray<string[]>;
let j: Array<readonly string[]>;
```


Index signatures must provide meaningful labels for keys. Use ES6 `Map` and `Set` unless only an index signature
can express the structure. When the set of keys is statically known, use `Record<Keys, ValueType>`; do not
write it as an associative array.

```
const fileSizes: {[fileName: string]: number} = {};
fileSizes["readme.txt"] = 541;
```

```
const users: {[userName: string]: number} = ...;
```


Use the simplest type construct that can express the code. When interface extension can express it, use
interface extension; do not trade it for mapped or conditional types just to be brief. Mapped and conditional
types are allowed when the simplest construct is still insufficient.

```
interface FoodPreferences {
    favoriteIcecream: string;
    favoriteChocolate: string;
}
```

```
// FoodPreferences here has the same fields as the two food fields selected above; the example does not
// repeat the fields.
interface FoodPreferences { }
interface User extends FoodPreferences {
    shoeSize: number;
    // User extends food preferences, so in addition to shoe size it contains the ice cream and chocolate
    // fields, which callers can read directly.
}
```


Prefer concrete types or `unknown` with narrowing; avoid using `any` to bypass known static errors. At
third-party boundaries where no type can be expressed, limit `any` to the smallest scope and state the reason.
Test doubles should implement the narrow interface that the subject actually depends on.

```
// Reading the bibliography depends only on the get method; declare the double against the same narrow
// interface so type checking points out differences between the test and the interface when the signature
// changes.
const mockBookService: Pick<BookService, "get"> = {
    get() {
        return mockBook;
    },
};
```


```
// unknown can accept any value, including null and undefined, but its properties cannot be read before
// narrowing or assertion.
const val: unknown = value;
```


```
// Describe server JSON with a declaration-merged interface; fields added later can be added in another
// declaration with the same name.
declare interface MyUserJson {
    name: string;
    email: string;
}

// A recurring union may be named with a type alias. This alias is not an object literal, so it need not
// become an interface. This example does exactly that.
type MyType = number|string;

// An object returned only at this one place may be written in the return type; no need to declare an
// interface just for this one return. This example does exactly that.
function getTwoThings(): {something: number, other: string} {
    // Statements unrelated to this rule are omitted here; readers only need the remaining lines to judge
    // whether the style meets the requirement.
    return {something, other};
}

// When a library function does not care about the element's concrete type, use a type parameter instead of
// any, so callers can carry the element type back.
function nicestElement<T>(items: T[]): T {
    // The function body selects the most suitable element among these. When the kinds of elements need to be
    // constrained, put the constraint on T, for example requiring it to be an HTMLElement.
}
```


`{}` is forbidden in most use cases. Use `unknown` (any value, including `null` or `undefined`),
`Record<string, T>` (dictionary-style objects), or `object` (excludes primitive types, leaving only non-empty
functions and objects) instead.

Do not declare a `Pair` interface for paired values; use tuple types. Use an interface when meaningful
property names are needed; when an interface is too heavy, use an inline object literal type.

```
function splitHostPort(address: string): {host: string, port: number} {
    ...
}

// The caller unpacks the return value by tuple position: the left is the first half and the right is the
// second half; the order must match the declaration. This example does exactly that.
const address = splitHostPort(userAddress);
use(address.port);

// You can also destructure host and port by field name; the effect is close to a tuple, but callers need not
// remember which position comes first. This example does exactly that.
const {host, port} = splitHostPort(userAddress);
```


```
function splitInHalf(input: string): [string, string] {
    ...
    return [x, y];
}

// The caller unpacks the return value by tuple position: the left is the first half and the right is the
// second half; the order must match the declaration. This example does exactly that.
const [leftHalf, rightHalf] = splitInHalf("my string");
```


Do not use the wrapper types `String`, `Boolean`, `Number`, and `Object`. Use `string`, `boolean`, and
`number`. Use `{}` to mean everything except `null` and `undefined`, or lowercase `object` to further exclude
`string`, `boolean`, `number`, `symbol`, and `bigint`. Do not call wrapper types as constructors.

Do not create APIs that are generic only in the return type. When using an existing API that is generic only
in the return type, explicitly specify the generic.

## 8. Toolchain requirements

Run type checking according to the owning package's `tsc` project, and pass the repository's Biome and Prettier
checks. Follow each package's actual check scope; for example, the Web package-level gate runs lint on tests,
while the default `tsconfig` includes only `src` and `vite.config.ts`. When types of other files must be
proven, use a type-checking project that covers those files.

Production code must not use `@ts-ignore`, `@ts-expect-error`, or `@ts-nocheck` to skip type checking. Fix the
type, declaration, or runtime validation. A unit test that needs to verify the compiler rejects a particular
usage may use `@ts-expect-error` on the target line and state the expected failure reason; confirm that the
case is actually checked by `tsc`.

Whether a tool directive is recognized by the compiler or formatter is judged separately from whether the
comment audit counts it as functional code. Current TypeScript/JavaScript measurement supports only
`/* @vite-ignore */` that meets the dynamic import position and spelling requirements; other real comments
continue to be handled by the ordinary rules. See the
[tool syntax measurement ADR](https://github.com/baofengbaofeng/VeriQ-Knowledge/tree/dev/架构设计与决策记录/README.md#adr-028).

## 9. Comments and documentation

Write documentation intended for code users as JSDoc blocks whose opening and closing delimiters each occupy
their own line. Use `//` line comments for implementation comments. Every comment must be written in English.
The product name VeriQ and technical identifiers may remain as-is. Each line must obey the
[display-width requirement](../coding-standard.md#11-unified-display-column-width-calculation); anything beyond it must be wrapped.

Multi-line implementation comments must be indented at the same level as the surrounding code and must use
multiple `//` lines; `/* */` is forbidden. Do not draw boxes around comments with asterisks or other
characters.

```
// Multi-line implementation comments use consecutive double slashes, one comment per line; do not switch to
// a block comment that wraps the explanation into one piece. This example does exactly that.
```


JSDoc must always place `/**` and `*/` each on its own line, with the body starting on the next line with
` * `. Expand it even if it could fit on a single line.
JSDoc's first effective body line and continuation lines are measured per the
[comment body length](../coding-standard.md#12-comment-body-length).

```
/**
 * Multi-line documentation wraps at ordinary sentence boundaries, and each parameter tag occupies its own
 * line; do not squeeze the description and tags onto the same line. This example does exactly that.
 * @param arg The number handed to the function for processing; callers must ensure it is a finite value.
 */
function doSomething(arg: number) { … }
```


JSDoc must be written in Markdown and may contain HTML. Lists must be written as Markdown lists.

```
/**
 * Weight is determined by the following three items together; lists must be written in Markdown so
 * documentation tools preserve the bullet points.
 *
 * - Number of items sent
 * - Number of items received
 * - Timestamp of the last occurrence
 */
```


```
/**
 * This function performs one transformation based on its argument; documentation should say who receives the
 * result, not merely restate the function name.
 */
function doSomething(arg: number) { … }
```


Most JSDoc tags must occupy their own line and be at the start of the line. Block tags after a line break must
be indented four spaces. Description text after a line break must not be horizontally aligned with the
preceding lines. When wrapping an `@desc` or `@fileoverview` description, do not indent.

```
/**
 * Convert all boxes to piece counts at five items per box; callers should first exclude incomplete boxes, and
 * the return value is only for summarizing full boxes.
 * @param boxCount Number of filled boxes.
 *     Incomplete boxes should be counted separately and their piece counts added to the result.
 * @return Total piece count for full boxes.
 */
export function countBoxedItems(boxCount: number): number {
    return boxCount * 5;
}
```


```
/**
 * Parameter tags must each occupy their own line; do not write two @param tags on the same line, because the
 * parser cannot separate the two descriptions.
 * @param left Left operand of the addition; callers pass a number with units already aligned.
 * @param right Right operand of the addition; its unit must match the left operand.
 */
function add(left: number, right: number) { ... }
```


Provide English JSDoc that conforms to the general rules for top-level exports, public methods, public
classes, public interfaces, and type definitions. Tool loading entry points are also covered. Describe
interface behavior or boundaries; avoid restating names. Key internal paths must also retain necessary
documentation.

A class's JSDoc must explain when to use the class and the conditions needed for correct use. Public
constructors must provide English documentation conforming to the general rules, as required for public APIs.

Methods must provide English descriptions and obey the [body length](../coding-standard.md#12-comment-body-length)
and [display width](../coding-standard.md#11-unified-display-column-width-calculation) requirements. Parameter and return tags are
used only when they add information not already provided by the type signature.

Parameter properties must be documented with JSDoc's `@param` annotation. Do not declare types in `@param` or
`@return`. Do not write the corresponding JSDoc tag on code that already uses keywords such as `implements`,
`enum`, `private`, or `override`.

```
/**
 * This class demonstrates that parameter property documentation goes on the constructor's parameter tags,
 * not beside the fields in the class body. This example does exactly that.
 */
class ParamProps {
    /**
     * A parameter property declares both a constructor parameter and an instance field; the description goes
     * on the corresponding parameter tag and is not repeated beside the field. This example does exactly
     * that.
     * @param percolator Percolator used for brewing, still readable through the same-named field after
     *     construction.
     * @param beans Coffee beans to brew this time; the constructor stores them as an instance field.
     */
    constructor(
        private readonly percolator: Percolator,
        private readonly beans: CoffeeBean[]) {}
}
```

```
/**
 * This class demonstrates that documentation for ordinary fields goes directly above the field, not in the
 * constructor's parameter list. This example does exactly that.
 */
class OrdinaryClass {
    /**
     * Coffee beans used the next time brew is called. Replacing this field changes the ingredient used for the
     * next brew.
     */
    nextBean: CoffeeBean;

    constructor(initialBean: CoffeeBean) {
        this.nextBean = initialBean;
    }
}
```


Comments that merely restate parameter names and types are forbidden. `@param` and `@return` are allowed only
when they add information; otherwise they must be omitted.

```
/**
 * Send a start request to the brewing service and prepare this pot of coffee by litre; the litre count passed
 * by the caller cannot exceed the pot's capacity.
 * @param amountLitres Litres for this brew, which must fit in the current pot's capacity; callers must reduce
 *     the amount when it exceeds the capacity.
 */
brew(amountLitres: number, logger: Logger) {
    // Statements unrelated to this rule are omitted here; readers only need the remaining lines to judge
    // whether the style meets the requirement.
}
```


When method names and parameter values are insufficient to convey parameter meaning, parameter name comments
must be used. Before adding one, refactor the method to accept and destructure an interface unless doing so is
infeasible. A parameter name comment is placed before the parameter value and contains the parameter name and
an `=` suffix. When a file already has a legacy style of placing comments after parameter values with the `=`
omitted, that style may continue within that file.

```
// The call site repeats the parameter name before or after the value, because true and a string alone do not
// show whether they correspond to shouldRender or name.
someFunction(obviousParam, true /* shouldRender */, "hello" /* name */);
```


```
// The call site repeats the parameter name before or after the value, because true and a string alone do not
// show whether they correspond to shouldRender or name.
someFunction(obviousParam, /* shouldRender= */ true, /* name= */ "hello");
```


When a class, method, or property has both a decorator and JSDoc, the JSDoc must be written before the
decorator. Do not write JSDoc between the decorator and the decorated statement.

```
/**
 * This component registers itself with the component registry during the loading phase; callers can query the
 * registration result before creating an instance, and the registry decides when to create the instance.
 */
@registered
export class RegisteredComponent {}
```


## 10. Policy

For style questions not explicitly resolved by this standard, follow what other code in the same file already
does. When that still does not resolve it, mirror other files in the same directory.

Brand-new files must use this guide's style regardless of what other files in the same package do. When adding
new code to a file that does not conform to this guide, first reformat the existing code. When such
reformatting is not done, new code must match the existing code in the same file as closely as possible, but
must not violate this guide.

There is no requirement to convert all existing code to the current style. When a file receives a significant
change, that file must conform to this guide. Large style-only changes unrelated to the focus of a change must
be split into a separate change.

Deprecated methods, classes, or interfaces must be marked with `@deprecated`. Deprecation comments must include
a simple, clear explanation telling people how to fix call sites.

Generated source follows the general rules for display width, applicable block comment layout, and public
contract naming. Modify the generator and regenerate. Identifiers determined by external contracts keep the
spelling required by the contract. Comment coverage exclusion scope is governed by the general rules' actual
audit rules.

Code must import the libraries it uses.
