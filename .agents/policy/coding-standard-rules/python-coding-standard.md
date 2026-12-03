# Python Coding Standard

The following VeriQ adaptation is normative; where it disagrees with the Google original, this
document prevails. This style guide lists the practices Python programs must follow and must avoid.

- Code blocks use 4-space indentation. Tabs are forbidden. Docstring hanging indentation is 4 spaces.
- Code, import statements, and comments must all comply with the
  [display column width requirement](../coding-standard.md#11-unified-display-column-width-calculation).
- Comments, including docstrings and inline explanations, must be written in English. The product
  name VeriQ and technical identifiers may remain as-is.
- Comments must comply with the
  [body length requirement](../coding-standard.md#12-comment-body-length). Explain what the code is doing;
  do not pad length with slogans.
- Static checks must use pylint together with `srv/pylintrc`. Normal releases also check Ruff, strict
  mypy, Black, and Ruff formatting. Commands and check scope are defined by the
  [release entry point](../../../scripts/build_release.py); tool settings are in `srv/pyproject.toml`
  and `srv/pylintrc`.

## 1. Background

Python programs must obey the mandatory items in this document and must not do the forbidden items.
The interpreter is Python 3.12 only.

## 2. Python Language Rules

### 2.1 Static Checking

Code must be checked with pylint using pylintrc.

After confirming a false positive or an external interface requirement, prefer the narrowest
possible pylint suppression and explain the specific reason next to it. pylint directives continue
to count as ordinary comments; layout-preserving directives get no measurement exemption. See the
[end-of-line type-check directive measurement ADR](../../../docs/decisions/0030-行尾类型检查指令计量.md)
for the approved Python fixed tool tokens and their eligibility.

```
# BaseHTTPRequestHandler dispatches to do_PUT based on the HTTP method name; the name follows the
# base class convention, so the naming diagnostic is suppressed only here.
def do_PUT(self) -> None:  # pylint: disable=invalid-name
    ...
```

Unused parameters must be removed at the start of the function with `del`, with an English comment.
The first line of valid body text in that comment block must comply with the
[body length requirement](../coding-standard.md#12-comment-body-length). Writing only "Unused." is
forbidden. Still allowed: naming an unused parameter `_`, prefixing it with `unused_`, or assigning
it to `_`; new code must not use these forms because they break keyword arguments and cannot force
the parameter to actually be unused.

```
def viking_cafe_order(spam: str, beans: str, eggs: str | None = None) -> str:
    del beans, eggs  # This Viking order never reads beans or eggs; del marks them unused, not blank.
    return spam + spam + spam
```


### 2.2 Imports

Generally prefer importing packages or modules so call sites show where a symbol comes from.
Importing symbols needed for type annotations directly is allowed, as are the repository's existing
framework base classes, decorators, and other idiomatic public APIs. Use `from __future__` as the
language requires.

One of the following forms must be used:

- `import x` for importing packages and modules.
- `from x import y` for a submodule with an explicit source or a symbol allowed to be imported
  directly.
- `from x import y as z` only when importing two modules both named `y`, when `y` conflicts with a
  top-level name in the current module, when `y` conflicts with a common parameter name of a public
  API (for example `features`), when `y` is unwieldy, or when `y` is too generic in context.
- `import y as z` only when `z` is a standard abbreviation (for example `import numpy as np`).

Explicit relative imports within the same installed package are allowed, keeping the import style
consistent within a module. Cross-package dependencies use absolute imports. Relying on the current
working directory to resolve local files is forbidden.

```
from sound.effects import echo
...
echo.EchoFilter(input, output, delay=0.7, atten=4)
```


### 2.3 Packages

New code imports modules by full package path or by an explicit relative path within the same
package. Assuming the directory containing the main program is on `sys.path` is forbidden.
`import jodie` looks for a top-level module or package and cannot express an intra-package
dependency.

```
# This uses the full module name absl.flags to reference flags, so readers need not guess which
# package flags came from.
import absl.flags
from doctor.who import jodie

_FOO = absl.flags.DEFINE_string(...)
```

```
# After importing the flags module from absl, call it by module name; there is no need to write the
# full absl.flags prefix every time.
from absl import flags
from doctor.who import jodie

_FOO = flags.DEFINE_string(...)
```


### 2.4 Exceptions

Exceptions are allowed and must satisfy the following conditions:

- Use built-in exception classes where appropriate. Use `TypeError` for a wrong argument type and
  `ValueError` when the type is right but the value violates a precondition.
- Do not use `assert` in place of conditional checks or precondition validation. `assert` must not
  become a critical part of application logic. The code must still hold after deleting the `assert`.
  Conditions in `assert` are not guaranteed to be evaluated. In pytest-based tests, using `assert`
  to check expectations is mandatory.
- When a library or package defines its own exceptions, they must inherit from an existing exception
  class. Exception names must end with `Error` and must not be redundant (no redundancy such as
  `foo.FooError`).
- Prefer catching exception types you can handle explicitly. Catch broadly only when you need to
  re-raise or convert the error into a failure result at a clear isolation boundary. An isolation
  boundary logs a safe English message per the
  [fail-closed rules](../coding-standard.md#5-error-handling-and-fail-closed) and preserves explicit failure
  semantics.
- The `try` block must be as small as possible.
- Code that must run whether or not the `try` block raises must go in `finally`.

```
def connect_to_next_port(self, minimum: int) -> int:
    """Starting from the caller-supplied minimum, connect to the next open port and return it, as in this example.

    Args:
        minimum: The lower bound on the port; must be greater than or equal to 1024.
    Returns:
        The new port actually connected to, used as the lower bound for the next search.
    Raises:
        ConnectionError: No connectable port exists at or above the lower bound.
    """
    if minimum < 1024:
        # ValueError: the caller violated the port lower bound; Raises does not promise a specific exception here.
        raise ValueError(f'Min. port must be at least 1024, not {minimum}.')
    port = self._find_next_open_port(minimum)
    if port is None:
        raise ConnectionError(
                f'Could not connect to service on port {minimum} or higher.')
    # This assert does not affect the logic below; it only confirms in development that the port is not below the bound.
    assert port >= minimum, (
            f'Unexpected port {port} when minimum was {minimum}.')
    return port
```


### 2.5 Mutable Global State

Mutable global state is forbidden.

Exception: when there is a genuine reason, a mutable global entity must be declared at module level
or as a class attribute with a leading `_` in its name. External access must go through a public
function or class method. The comment, or documentation linked from the comment, must explain why
mutable global state is used.

Module-level constants must be used, and their names must be all uppercase with underscores.

### 2.6 Nested, Local, and Inner Classes and Functions

Nested local functions or classes are allowed when they need to close over local variables. Inner
classes are allowed.

Aside from local values that close over `self` or `cls`, nested functions or classes are forbidden.
Do not nest a function merely to hide it from module consumers. Prefix its name with `_` at module
level so tests can access it.

### 2.7 Comprehensions and Generator Expressions

Simple list, dictionary, and set comprehensions and generator expressions are allowed. The mapping
expression, `for` clause, and filter expression must each fit on one line. Multiple `for` clauses
are forbidden, as are multiple filter expressions. Complex cases must be rewritten as loops.
Readability takes precedence over brevity: rewrite as a loop when complex, and do not keep a
hard-to-read comprehension for brevity.

```
result = [mapping_expr for value in iterable if filter_expr]

result = [
        is_valid(metric={'key': value})
        for value in interesting_iterable
        if a_longer_filter_expression(value)
]

descriptive_name = [
        transform({'key': key, 'value': value}, color='black')
        for key, value in generate_iterable(some_input)
        if complicated_condition_is_met(key, value)
]

result = []
for x in range(10):
    for y in range(5):
        if x * y > 10:
            result.append((x, y))

return {
        x: complicated_transform(x)
        for x in long_generator_function(parameter)
        if x is not None
}

return (x**2 for x in range(10))

unique_names = {user.name for user in users if user is not None}
```


### 2.8 Default Iterators and Operators

For types that support them (lists, dictionaries, files, etc.), use the default iterators and
membership test operators (`in`, `not in`). Use iterator methods; do not call methods that return a
list just to iterate. Do not modify a container while iterating over it.

```
for key in adict: ...
if obj in alist: ...
for line in afile: ...
for k, v in adict.items(): ...
```


### 2.9 Generators

Use generators when needed. A generator function's docstring must use `Yields:`; `Returns:` is
forbidden.

When a generator manages an expensive resource, resource ownership must be explicit, and a context
manager must guarantee cleanup even on early exit. A plain `for` in Python 3.12 does not guarantee
the generator is closed on early exit.

### 2.10 Lambda Functions

Single-line lambdas are allowed. `map()` or `filter()` with a `lambda` is forbidden; rewrite it as a
generator expression. For common operations such as multiplication, use functions from the
`operator` module rather than lambdas.

When a lambda's code spans multiple lines or is longer than 60 to 80 characters, rewrite it as an
ordinary nested function.

### 2.11 Conditional Expressions

Conditional expressions are allowed in simple cases. The truthy expression, the `if` expression, and
the `else` expression must each be on one line. Rewrite as a full `if` statement when it becomes
complex.

```
one_line = 'yes' if predicate(value) else 'no'
slightly_split = ('yes' if predicate(value)
                  else 'no, nein, nyet')
the_longest_ternary_style_that_can_be_done = (
    'yes, true, affirmative, confirmed, correct'
    if predicate(value)
    else 'no, false, negative, nay')
```


### 2.12 Default Argument Values

Default argument values are allowed in most cases. Do not use mutable objects as defaults in
function or method definitions. Default arguments are evaluated only once at module load, so do not
use values that would be fixed at load time but should change later (for example `time.time()` or an
unresolved flag value) as defaults.

```
def foo(a, b=None):
    if b is None:
        b = []
def foo(a, b: Sequence | None = None):
    if b is None:
        b = []
# The empty tuple is immutable, so using it as a default cannot change between calls; the caller
# sees the same empty tuple every time.
def foo(a, b: Sequence = ()):
    ...
```


### 2.13 Properties

Properties are allowed only for reads and writes that need little computation or logic. The
implementation must match the expectations of ordinary attribute access: cheap, direct, and
unsurprising. Do not use a property merely to read and write one internal attribute simultaneously.
Properties may control access or compute a derived value that is easy to derive.

Properties must be created with `@property`. Hand-implemented property descriptors are an advanced
feature, forbidden under 2.18. Do not use a property to implement a computation that a subclass may
later want to override and extend.

### 2.14 Truthiness and Falsiness

Use implicit falsiness, for example `if foo:`. The following exceptions are mandatory:

- When checking `None`, use `if foo is None:` or `is not None`.
- Do not compare a boolean variable with `False` using `==`. Use `if not x:`. When you need to
  distinguish `False` from `None`, chain the expression, for example `if not x and x is not None:`.
- For sequences (strings, lists, tuples), rely on an empty sequence being false. Do not use
  `len(seq)` in place of `if seq:` or `if not seq:`.
- A value known to be an integer and not the result of `len()` must be compared with the integer
  `0`.
- The string `'0'` is truthy; it must not be treated as false.
- When testing whether an `np.array` is empty, use `.size` (for example `if not users.size`). Do
  not put a NumPy array directly into an implicit boolean context.

```
if not users:
    print('no users')

if i % 10 == 0:
    self.handle_multiple_of_ten()

def f(x=None):
    if x is None:
        x = []
```


Using `x = x or []` in place of an explicit `None` check is forbidden.

### 2.15 Lexical Scoping

Nested functions may read outer-function variables via lexical scoping. Assigning to a name in a
block makes all references to that name local. A `global` declaration makes the name global. Do not
rely on such an assignment to read an outer variable of the same name.

```
def get_adder(summand1: float) -> Callable[[float], float]:
    """The returned closure adds later values to the addend fixed at construction time, as in this example.
    """
    def adder(summand2: float) -> float:
        return summand1 + summand2

    return adder
```


### 2.16 Function and Method Decorators

Decorators are allowed when they provide a clear benefit and must satisfy the following
restrictions:

- Decorators must follow the same import and naming guidelines as functions.
- A decorator's docstring must clearly state that the function is a decorator.
- Unit tests must be written for decorators.
- A decorator itself must have no external dependencies (files, sockets, database connections,
  etc.). A decorator called with valid arguments must succeed in all cases.
- Do not use `staticmethod` unless forced to by an API defined by an existing library. Rewrite it as
  a module-level function.
- `classmethod` is allowed only when writing a named constructor or a class-specific routine that
  modifies necessary global state (for example a process-wide cache).

```
class C:
    @my_decorator
    def method(self):
        # The method body is omitted here; this example only cares that the decorator is written
        # above def rather than assigning the decorated function back.
```


### 2.17 Threads

Do not rely on the atomicity of built-in types, nor on the atomicity of variable assignment.

Pass data between threads using `Queue` from the `queue` module. When `Queue` cannot be used, use the
`threading` module and its locking primitives, and must use `threading.Condition`; lower-level locks
are forbidden.

### 2.18 Advanced Features

Do not use custom metaclasses, access bytecode, just-in-time compile, dynamic inheritance, object
reparenting, import tricks, reflection (for example some uses of `getattr()`), modifying system
internals, or `__del__` for custom cleanup.

Modules and classes in the standard library that use these features internally may be used, for
example `abc.ABCMeta`, `dataclasses`, and `enum`.

### 2.19 Modern Python: from __future__ Imports

VeriQ's Python interpreter is 3.12 only. `generator_stop` is already the language default in 3.12: a
`StopIteration` raised inside a generator becomes a `RuntimeError`. Therefore do not write
`from __future__ import generator_stop`, and do not keep that import for earlier interpreters.

Other `from __future__` imports are allowed only when still needed in 3.12, for example
`annotations`, to defer annotation evaluation.

### 2.20 Typed Code

Prefer type annotations in source. Normal releases run the repository's configured strict mypy on
service source, build scripts, and release helper modules. When separate annotations are needed for
third-party interfaces or extension modules that lack type information, use `.pyi` type stubs.

```
def func(a: int) -> list[int]:
```

```
a: SomeType = some_func()
```


Public APIs must be type-annotated when added or changed. When a dependency lacks type information,
first consider existing stubs, a narrow type wrapper, or runtime validation. For single-line
diagnostic handling that cannot be eliminated, see [Ignoring Types](#3187-ignoring-types).

## 3. Python Style Rules

### 3.1 Semicolons

Do not end a line with a semicolon, and do not put two statements on one line with a semicolon.

### 3.2 Line Width

Code lines and comment lines must comply with the
[display column width requirement](../coding-standard.md#11-unified-display-column-width-calculation); comment body text that
exceeds it must be wrapped. The first line of valid body text in a comment block must be written in
English and comply with the [body length requirement](../coding-standard.md#12-comment-body-length). The
English summary of a docstring is subject to both requirements as well; see
[Docstrings](#381-docstrings).

The display column width limit also applies to import statements, long string constants, machine
instructions, URLs in comments, and lines the formatter cannot fit within the limit. When the
formatter cannot fit them, rewrite the expression or split the statement.

Do not use backslashes for explicit line continuation. Use implicit continuation inside parentheses,
brackets, and braces. When necessary, add an extra pair of parentheses around the expression.
Backslash-escaped newlines inside a string are not covered by this prohibition.

```
foo_bar(self, width, height, color='black', design=None, x='foo',
        emphasis=None, highlight=0)
```

```
if (width == 0 and height == 0 and
    color == 'red' and emphasis == 'strong'):

(bridge_questions.clarification_on
 .average_airspeed_of.unladen_swallow) = 'African or European?'

with (
    very_long_first_expression_function() as spam,
    very_long_second_expression_function() as beans,
    third_thing() as eggs,
):
    place_order(eggs, beans, spam, beans)
```


When a literal string does not fit on one line, use parentheses for implicit continuation. Break at
the highest possible syntactic level. When two breaks are needed, both must be at the same syntactic
level.

```
bridgekeeper.answer(
    name="Arthur", quest=questlib.find(owner="Arthur", perilous=True))

answer = (a_long_line().of_chained_methods()
          .that_eventually_provides().an_answer())

if (
    config is None
    or 'editor.language' not in config
    or config['editor.language'].use_spaces is False
):
    use_tabs()
```


```
x = ('This will build a very long long '
     'long long long long long long string')
```


A URL in a comment may occupy its own line; it must still comply with the
[display column width requirement](../coding-standard.md#11-unified-display-column-width-calculation). Do not break a URL in
the middle with a backslash.

```
# Put the field's full description in the link on the next line; never break the URL itself, or
# readers cannot open it.
# Keep the spec link on its own line so readers and tools can copy it whole, as in this example.
# http://www.example.com/us/developer/documentation/api/content/v2.0/csv_file_name_extension_specification.html
```


### 3.3 Parentheses

Do not use unnecessary parentheses. Parentheses around tuples are allowed. Do not use parentheses in
`return` statements or conditional statements unless for implicit continuation or to mark a tuple.
Single-element tuples must use parentheses and a trailing comma, for example `(foo,)`.

```
if foo:
    bar()
while x:
    x = bar()
if x and y:
    bar()
if not x:
    bar()
# Parentheses make a single-element tuple clearer than a trailing comma alone, as in this example.
onesie = (foo,)
return foo
return spam, beans
return (spam, beans)
for (x, y) in dict.items(): ...
```


### 3.4 Indentation

Code blocks use 4-space indentation. Tabs are forbidden.

Implicit continuation must align wrapped elements vertically with the content after the opening
delimiter, or use a 4-space hanging indent. Do not mix the two alignments in one call. Do not use
2-space hanging indents. Closing parentheses, brackets, or braces may be placed at the end of the
expression or on their own line; on their own line, they must be indented at the same level as the
line with the corresponding opening bracket. When a dictionary value wraps to the next line, it must
be hanging-indented 4 more spaces relative to the key.

```
# Continuation lines align with the first argument after the open paren, showing they share one
# call, as in this example.
foo = long_function_name(var_one, var_two,
                         var_three, var_four)
meal = (spam,
        beans)

# Dictionary continuation lines align after the opening brace, so a long entry still reads as one
# literal, as in this example.
foo = {
    'long_dictionary_key': value1 +
                           value2,
    ...
}

# No arguments on the first line; wrapped lines are indented 4 spaces, and the closing bracket may
# follow the last item, as in this example.
foo = long_function_name(
    var_one, var_two, var_three,
    var_four)
meal = (
    spam,
    beans)

# No arguments on the first line; the hanging indent is 4 spaces and the closing bracket is on its
# own line, aligned with the opening line, as in this example.
foo = long_function_name(
    var_one, var_two, var_three,
    var_four
)
meal = (
    spam,
    beans,
)

# When a dictionary value wraps, indent it 4 spaces past the key instead of squeezing it into the
# key's column, as in this example.
foo = {
    'long_dictionary_key':
        long_dictionary_value,
    ...
}
```


#### 3.4.1 Trailing Commas in Item Sequences

A trailing comma is required in an item sequence only when the closing container token `]`, `)`, or
`}` is not on the same line as the last item. When they are on the same line, a trailing comma is
forbidden. Single-element tuples must use a trailing comma. When there is a `,` after the last item,
Black or Pyink must format the container one item per line.

```
golomb3 = [0, 1, 3]
golomb4 = [
    0,
    1,
    4,
    6,
]
```


### 3.5 Blank Lines

Two blank lines are required between top-level function definitions and class definitions. One blank
line is required between method definitions, and also between a `class` docstring and the first
method. Blank lines after the `def` line are forbidden. There is no uniform count for single blank
lines inside a function or method. Related comments immediately preceding a definition may be placed
without a blank line right before the definition; explanations that fit in a docstring must go in
the docstring.

### 3.6 Whitespace

No whitespace inside parentheses, brackets, or braces. No whitespace before a comma, semicolon, or
colon. Whitespace is required after a comma, semicolon, or colon, except at end of line. No
whitespace before the opening bracket that starts an argument list, index, or slice. No trailing
whitespace.

```
spam(1)
```

```
dict['key'] = list[index]
```


```
if x == 4:
    print(x, y)
x, y = y, x
```


```
spam(ham[1], {'eggs': 2}, [])
```


Spaces are required around assignment, comparison, and binary boolean operators. For the unary
boolean `not`, leave one space after it. Spaces around arithmetic operators follow the repository
formatter's output.

```
x == 1
```


Do not add spaces around `=` when passing keyword arguments or defining default parameter values.
Exception: when a type annotation is present, spaces are required around the `=` of a default
parameter value.

```
def complex(real, imag=0.0): return Magic(r=real, i=imag)
def complex(real, imag: float = 0.0): return Magic(r=real, i=imag)
```


Do not vertically align tokens on consecutive lines with spaces (applies to `:`, `#`, `=`, etc.).
Leave exactly two spaces between an end-of-line comment and the code.

```
foo = 1000  # End-of-line comments explain this assignment and keep two spaces from the code; do not pad to align it.
long_name = 2  # This comment avoids aligning with the one above; alignment causes spurious whitespace diffs.

dictionary = {
        'foo': 1,
        'long_name': 2,
}
```


### 3.7 Shebang Lines

`.py` modules invoked by `python`, `python -m`, or a package entry point need no shebang. Prefer
these entry points in the repository to keep the Python 3.12 environment. For Python files that
really must be executed directly by the operating system, first define an approved measurement
scheme for the shebang. Python shebangs still go through ordinary comment checks. An approved shell
shebang counts as a code line per the
[trusted comment parser ADR](../../../docs/decisions/0026-可信注释解析器.md).

### 3.8 Comments and Docstrings

Docstrings for modules, functions, and methods, and inline comments, must use the formats in this
section.

#### 3.8.1 Docstrings

A docstring is the first statement in a package, module, class, or function. Use triple double
quotes `"""` (PEP 257). The summary must be written in English on a single physical line, ending
with `.`, `?`, or `!`, and must comply with the
[first-line body length](../coding-standard.md#12-comment-body-length) and
[full-line display column width](../coding-standard.md#11-unified-display-column-width-calculation) requirements. When
writing more, put a blank line after the summary, and start the rest at the same column as the first
quote on the first line.

#### 3.8.2 Modules

Every file must contain the project license boilerplate. A file must start with a docstring
describing the module's content and usage.

```
"""Describe in English what the module provides and where callers enter, not just repeat the file name, as here.

Leave a blank line, then describe overall behavior. Add exported classes and functions as needed,
with a minimal call example.

    foo = ClassFoo()
    bar = foo.function_bar()
"""
```


Test modules do not need a module-level docstring. `unittest.TestCase` subclasses do not need a class
docstring, and `test_` methods in those subclasses do not need a method docstring. Omit docstrings
that merely repeat the class or method name. Do write a docstring when it adds information, for
example how to run the test or an explanation of unusual setup or external dependencies. Docstrings
that add no new information are forbidden.

```
"""This test treats golden files as expected output; on failure, compare those files, not just assertion text, as here.

Updating golden files requires passing --update_golden_files explicitly; do not rewrite expected
results during a normal run.
"""
```

```
def test_foo_is_barred(self):
    """This test pins that bar applies to foo, rather than only confirming the test method is collected.
    """
```


#### 3.8.3 Functions and Methods

"Function" in this section means a method, function, generator, or property.

Every function with any of the following properties must have a docstring: it is part of the public
API, it is non-trivial in size, or its logic is not obvious.

The docstring must provide enough information for a reader to write a call without reading the
function's code. It must describe call syntax and semantics. Implementation details relevant to use
(for example modifying an argument as a side effect) must go in the docstring. Implementation
details irrelevant to callers must be written as comments next to the code, not in the docstring.

Docstrings in the same file must consistently use either the descriptive or the imperative style.
The docstring of a `@property` data descriptor must use the same style as the attribute; do not
write "Returns ...".

The following subsections start with a heading line ending in a colon. All content other than the
heading must use a 4-space hanging indent. When the function's name and signature are
self-explanatory, use a one-line docstring and omit these sections.

- `Args:` lists each parameter by name. The description follows the name, separated by a colon, with
  a space or newline after the colon. When a description does not fit on one line within the
  [display column width limit](../coding-standard.md#11-unified-display-column-width-calculation), use a hanging indent 4
  spaces deeper than the parameter name. Descriptions must be written in English. When the code has
  no corresponding type annotation, the description must include the required type. `*foo` and
  `**bar` must be listed by those names.
- `Returns:` (or `Yields:` for generators) describes the semantics of the return value, including
  type information not provided by type annotations. A function that returns only `None` does not
  need this section. Omission is allowed when the docstring starts with "Return", "Returns",
  "Yield", or "Yields" and the opening sentence adequately describes the return value. Do not use
  the old NumPy style of describing a tuple return as multiple individually named return values.
  Describe it as a tuple. Helper names need not match internal names in the function body. A
  generator's `Yields:` must document the object returned by `next()`, not the generator object
  itself.
- `Raises:` lists all exceptions relevant to the interface, with descriptions. The format matches
  `Args:`. Do not document exceptions raised only when the API defined by the docstring is violated.

```
def fetch_smalltable_rows(
    table_handle: smalltable.Table,
    keys: Sequence[bytes | str],
    require_all_keys: bool = False,
) -> Mapping[bytes, tuple[str, ...]]:
    """Read rows from Smalltable by the caller-supplied keys; string keys are encoded as UTF-8 first.

    table_handle must be an already open table. Whether missing rows cause failure is decided by
    require_all_keys.

    Args:
        table_handle: An already open smalltable.Table; the function does not open a connection for the caller.
        keys: The keys to read. Strings are encoded as UTF-8 before querying the table.
        require_all_keys: When true, if any key has no value, the whole batch is not returned.
    Returns:
        A mapping from keys to rows. Each row is a tuple of strings; returned keys are always bytes.
        A key missing from the dictionary means the row does not exist and require_all_keys was false at the time.
    Raises:
        IOError: An input/output error occurred while accessing Smalltable.
    """
```

```
def fetch_smalltable_rows(
    table_handle: smalltable.Table,
    keys: Sequence[bytes | str],
    require_all_keys: bool = False,
) -> Mapping[bytes, tuple[str, ...]]:
    """Read rows from Smalltable by the caller-supplied keys; string keys are encoded as UTF-8 first.

    When a parameter name is on its own line, the description starts on the next line with 4 more
    spaces of hanging indent.

    Args:
        table_handle:
            An already open smalltable.Table; the function does not open a connection for the caller.
        keys:
            The keys to read. Strings are encoded as UTF-8 before querying the table.
        require_all_keys:
            When true, if any key has no value, the whole batch is not returned.
    Returns:
        A mapping from keys to rows. Each row is a tuple of strings; returned keys are always bytes.
        A key missing from the dictionary means the row does not exist and require_all_keys was false at the time.
    Raises:
        IOError: An input/output error occurred while accessing Smalltable.
    """
```


Docstrings of decorated functions must describe the function's behavior after the decorator is
applied.

```
@contextlib.contextmanager
def read_from_remote_filesystem(url: str) -> Iterator[RemoteFile]:
    """Open a remote file for reading; the context manager closes it on exit, so callers need not close it manually.

    The decorator changes behavior visible to callers, so the docstring must describe the result
    after decoration.

    Args:
        url: The address of the remote file; the caller must keep it valid while open.
    Returns:
        A context manager that yields a read handle to the remote file upon entering the with block.
    """
    reader = remote_file_reader(url)
    try:
        yield reader
    finally:
        reader.close()
```


##### 3.8.3.1 Overridden Methods

When overriding a base class method, use `@override`. Public overriding methods must still provide
an English description that follows the general rules. Describe the observable behavior,
restrictions, or side effects this implementation honors, and leave duplicated generic contract
details in the base class. Key internal paths that need explanation must also be documented per the
general rules.

```
from typing import override


class Parent:
    """Exposes a read-only scope count so callers can size space by item count; the set is implementation-defined."""

    def count_items(self) -> int:
        """Returns the item count in scope so callers can size result capacity; reads do not change the set."""
        return 0


class Child(Parent):
    """Handles two predetermined items with a fixed scope so callers can size capacity without external queries."""

    @override
    def count_items(self) -> int:
        """Returns the two preselected items; the count reflects this fixed scope and reads do not modify them."""
        return 2
```


#### 3.8.4 Classes

A class definition must be followed by a docstring describing the class. Public attributes other
than properties must be documented in an `Attributes` section, in the same format as a function's
`Args`.

```
class SampleClass:
    """This instance records a breakfast preference and the egg count accumulated under it, for later methods to read.

    Public attributes go in Attributes; do not list property accessors here.

    Attributes:
        likes_spam: True means this instance accepts SPAM; false means it does not.
        eggs: The accumulated egg count, starting at zero and updated by the instance.
    """

    def __init__(self, likes_spam: bool = False):
        """Initializes the instance with the SPAM preference and zeroes eggs; the preference is written only here.

        Args:
            likes_spam: True means the instance accepts SPAM; the default does not.
        """
        self.likes_spam = likes_spam
        self.eggs = 0

    @property
    def butter_sticks(self) -> int:
        """How many butter sticks remain; computed from instance state rather than passed to the constructor.
        """
```


Class docstrings must start with a one-line summary describing what instances of the class
represent. Subclasses of `Exception` must describe what the exception represents; do not describe
the contexts in which it might occur. Do not repeat unnecessary information, for example that this
class is a class.

```
# A positive example spells out the object meaning or concrete type parameters so readers do not have to guess.
class CheeseShopAddress:
    """The address of a cheese shop; callers use it to locate the shop, not to describe the address class itself.
    """

class OutOfCheeseError(Exception):
    """Represents that cheese is out of stock; the object carries that state, not the call layer that raised it.
    """
```


When a class is decorated, the docstring must describe the class behavior after the decorator is
applied.

#### 3.8.5 Block and Inline Comments

Complex operations must be preceded by several lines of comments. Non-obvious places must have an
end-of-line comment. These comments must be at least 2 spaces from the code, start with `#`, and
then leave at least one more space before the comment text. Do not restate the code.

```
# Estimate i's array position with a weighted dictionary: extrapolate from max and length, then binary search.

if i & (i-1) == 0:  # True when i is 0 or a power of two; the operator alone does not reveal this bit test.
```


#### 3.8.6 Punctuation, Spelling, and Grammar

Comments must pay attention to punctuation, spelling, and grammar, using proper capitalization and
punctuation. Write complete sentences. Short end-of-line comments may be less formal, but the style
must be consistent.

### 3.9 Strings

Format strings using f-strings, the `%` operator, or the `format` method. Single concatenation with
`+` is allowed. Do not use `+` for formatting.

```
x = f'name: {name}; score: {n}'
x = '%s, %s!' % (imperative, expletive)
x = '{}, {}'.format(first, second)
x = 'name: %s; score: %d' % (name, n)
x = 'name: %(name)s; score: %(score)d' % {'name':name, 'score':n}
x = 'name: {}; score: {}'.format(name, n)
x = a + b
```


Do not accumulate strings with `+` and `+=` in a loop. Append each substring to a list and call
`''.join` on the list after the loop, or write each substring to `io.StringIO`.

```
items = ['<table>']
for last_name, first_name in employee_list:
    items.append('<tr><td>%s, %s</td></tr>' % (last_name, first_name))
items.append('</table>')
employee_table = ''.join(items)
```


Use double quotes for ordinary strings, following the repository's Black and Ruff output. Single
quotes kept to reduce escaping are subject to the actual results of both checks.

```
Python("Why are you hiding your eyes?")
Gollum("I'm scared of lint errors.")
Narrator('"Good!" thought a happy Python reviewer.')
```


Use `"""` for multiline strings and docstrings.

Multiline strings must not embed extra spaces in the string. When leading spaces are unacceptable,
use concatenated single-line strings or a multiline string with `textwrap.dedent()`. Backslash line
continuation inside a string literal is an escape and does not violate the ban on explicit
continuation.

```
long_string = """This is fine if your use case can accept
  extraneous leading spaces."""
```

```
long_string = ("And this is fine if you cannot accept\n" +
                              "extraneous leading spaces.")
```

```
long_string = ("And this too is fine if you cannot accept\n"
                              "extraneous leading spaces.")
```

```
import textwrap

long_string = textwrap.dedent("""\
  This is also fine, because textwrap.dedent()
  will collapse common leading spaces in each line.""")
```


#### 3.9.1 Logging

For logging functions that take a pattern string with `%-` placeholders as the first argument, the
first argument must be a string literal; f-strings are forbidden. Pattern arguments must be passed
as subsequent arguments. Do not pass an already-rendered message as the only argument.

```
import tensorflow as tf
logger = tf.get_logger()
logger.info('TensorFlow Version is: %s', tf.__version__)
```

```
import os
from absl import logging

logging.info('Current $PAGER is: %s', os.getenv('PAGER', default=''))

homedir = os.getenv('HOME')
if homedir is None or not os.access(homedir, os.W_OK):
    logging.error('Cannot write to home directory, $HOME=%r', homedir)
```


#### 3.9.2 Error Messages

Error messages (message strings on exceptions, or messages shown to users) must satisfy:

1. The message must match the actual error condition precisely.
2. Interpolated fragments must always be clearly recognizable as interpolations.
3. The message must allow simple automated processing (for example searching with grep).

```
if not 0 <= p <= 1:
    raise ValueError(f'Not a probability: {p=}')

try:
    os.rmdir(workdir)
except OSError as error:
    logging.warning('Could not remove directory (reason: %r): %r',
                                    error, workdir)
```


### 3.10 Files, Sockets, and Similar Stateful Resources

Files, sockets, and resources that use sockets internally or close in a similar way (database
connections, mmap mappings, h5py `File`, matplotlib.pyplot figure windows, etc.) must be explicitly
closed after use. Do not rely on `__del__` or finalizers for cleanup with observable side effects.

Use `with` statements. For file-like objects that do not support `with`, use
`contextlib.closing()`. When context-based resource management is infeasible, the code documentation
must clearly explain how the resource lifetime is managed.

```
import contextlib

with contextlib.closing(urllib.request.urlopen("http://www.python.org/")) as front_page:
    for line in front_page:
        print(line)
```


```
with open("hello.txt") as hello_file:
    for line in hello_file:
        print(line)
```


### 3.11 TODO Comments

Temporary, short-term, or adequate-but-imperfect code must use a `TODO` comment.

`TODO` must start with the all-uppercase word `TODO`, contain a context link in parentheses, and be
a defect reference. The context must be followed by a colon and an explanation string.

```
# TODO(example.com/12345): Verify cpufreq scaling saves power; keep experiments off the hot path.
```

Do not put the link after `TODO:` without parentheses. Do not use a person or team as the context.
For "do something at a future date", include a very specific date or a very specific event future
maintainers can understand, and track it with an issue.

### 3.12 Import Formatting

Imports must each occupy their own line. Imports from `typing` and `collections.abc` may import
multiple symbols on one line.

Imports must be at the top of the file, immediately after the module comments and docstring and
before module globals and constants. Group them from most generic to least generic:

1. Python future imports.
2. Python standard library imports.
3. Third-party module or package imports.
4. Code repository subpackage imports.
5. Application-specific imports belonging to the same top-level subpackage as this file are
   deprecated. New code must not group them separately; treat them like other subpackage imports.

Within each group, sort lexicographically by each module's full package path, ignoring case. One
blank line between groups is allowed. Do not leave intra-package imports inside functions.

```
from collections.abc import Mapping, Sequence
import os
import sys
from typing import Any, NewType
```

```
from __future__ import annotations
```

```
import sys
```

```
import tensorflow as tf
```

```
from otherproject.ai import mind
```

```
import collections
import queue
import sys

from absl import app
from absl import flags
import bs4
import cryptography
import tensorflow as tf

from book.genres import scifi
from myproject.backend import huxley
from myproject.backend.hgwells import time_machine
from myproject.backend.state_machine import main_loop
from otherproject.ai import body
from otherproject.ai import mind
from otherproject.ai import soul
```


### 3.13 Statements

Generally one statement per line. Test and test result on the same line are allowed only when the
whole statement fits on one line. This is forbidden for `try`/`except`. It is allowed for `if` only
when there is no `else`.

```
if foo: bar(foo)
```


### 3.14 Getters and Setters

Getters and setters are allowed only when getting or setting a variable provides a meaningful role
or behavior, including when getting or setting is complex or expensive (now or in the reasonably
foreseeable future). When merely reading or writing one internal attribute, expose that attribute.
When setting a variable means state is invalidated or needs rebuilding, use a setter function. Use
properties for simple logic, or refactor until getters and setters are no longer needed.

Getters and setters must be named `get_foo()` and `set_foo()`. When property access was allowed in
the past, do not bind new getters or setters to that property. Code still using the old access must
fail obviously.

### 3.15 Naming

Names must be descriptive. This includes functions, classes, variables, properties, files, and any
other named entity. Do not abbreviate. Do not use abbreviations that are vague or unfamiliar to
readers outside the project, and do not abbreviate by deleting letters inside a word.

Python source files use the `.py` extension; type stubs use `.pyi`. Hyphens are forbidden.

#### 3.15.1 Forbidden Names

Single-character names are forbidden. Exceptions:

- counters or iterators (for example `i`, `j`, `k`, `v`)
- `e` as an exception identifier in `try`/`except`
- `f` as a file handle in a `with` statement
- unconstrained private type variables (for example `_T = TypeVar("_T")`,
  `_P = ParamSpec("_P")`)
- names consistent with established notation in a reference or algorithm

Descriptiveness must be proportional to the name's visibility. Do not overuse single-character
names in deeply nested scopes.

Also forbidden: hyphens (`-`) in package or module names; names reserved by Python such as
`__double_leading_and_trailing_underscore__`; offensive words; names that unnecessarily include the
variable's type (for example `id_to_name_dict`).

#### 3.15.2 Naming Conventions

Follow PEP 8 naming conventions. "Internal" means internal to a module, or protected or private
within a class.

A single leading underscore (`_`) marks protected module variables and functions. Unit tests may
access protected constants of the module under test.

Do not prefix instance variables or methods with double underscores. Use a single underscore.

Related classes and top-level functions must be in the same module. Do not limit yourself to one
class per module.

Class names must use CapWords. Module names must use `lower_with_under.py`. New `CapWords.py` module
names are forbidden.

Acronyms in CapWords must be fully uppercase, so `HTTPServerError`, not `HttpServerError`.

New unit test method names must follow PEP 8 `lower_with_under`, for example
`test_<method_under_test>_`. To stay consistent with CapWords function names in legacy modules,
underscores may appear in method names starting with `test` to separate logical components. One
prescribed pattern is `test _ `.

When Python code is tightly coupled to external or non-Python code bases (for example FFI to C++),
following a different naming convention for consistency with the other code base is allowed.

#### 3.15.3 File Naming

Name Python source files `lower_with_under.py`; type stubs use the corresponding
`lower_with_under.pyi`. Extensionless commands should preferably be provided through package entry
points.

#### 3.15.4 Naming Table

| Type | Public | Internal |
| --- | --- | --- |
| Package | `lower_with_under` | |
| Module | `lower_with_under` | `_lower_with_under` |
| Class | `CapWords` | `_CapWords` |
| Exception | `CapWords` | |
| Function | `lower_with_under()` | `_lower_with_under()` |
| Global/class constant | `CAPS_WITH_UNDER` | `_CAPS_WITH_UNDER` |
| Global/class variable | `lower_with_under` | `_lower_with_under` |
| Instance variable | `lower_with_under` | `_lower_with_under` (protected) |
| Method name | `lower_with_under()` | `_lower_with_under()` (protected) |
| Function/method parameter | `lower_with_under` | |
| Local variable | `lower_with_under` | |

#### 3.15.5 Mathematical Notation

For code with heavy mathematical content, short variable names must use the established notation
from a reference or algorithm, even if they would otherwise violate the style guide.

When using names based on established notation:

1. Reference the source of all naming conventions in a comment or docstring, and hyperlink to the
   academic material. When the source is inaccessible, document these naming conventions clearly.
2. Public APIs must use PEP 8 `descriptive_names`.
3. Use a narrowly scoped `pylint: disable=invalid-name`. With only a few variables, the directive
   must be an end-of-line comment at each site; with more, apply the directive at the start of the
   block.

### 3.16 Main Function

`pydoc` and unit tests require modules to be importable. When a file is intended to be used as an
executable, the main functionality must be in `main()`, and `if __name__ == '__main__'` must be
checked before running the main program.

When using absl, use `app.run`. Otherwise call `main()` inside that check.

```
def main():
    ...

if __name__ == '__main__':
    main()
```


```
from absl import app
...

def main(argv: Sequence[str]):
    # Handle only non-flag positional arguments here; leave flag parsing to the framework and do
    # not scan argv again in main.
    ...

if __name__ == '__main__':
    app.run(main)
```


Top-level code executes when the module is imported. Do not call functions, create objects, or
perform other operations at import time that should not run when the file is processed by `pydoc`.

### 3.17 Function Length

Use small, focused functions. There is no hard upper limit on function length. Split functions
longer than about 40 lines unless splitting harms program structure. Long, complex, hard-to-debug
functions, or one whose section is needed in multiple contexts, must be split into smaller
functions.

### 3.18 Type Annotations

#### 3.18.1 General Rules

- Annotating `self` or `cls` is not required. Use `Self` when correct type information requires it.
- `__init__` should explicitly annotate `-> None`. When the checker in use can already determine
  the return is `None`, the repository's strict mypy result prevails.
- Prefer types that describe real constraints; use `Any` only when type information truly cannot be
  obtained, and limit its propagation.
- In modules covered by strict mypy, internal functions must also satisfy full-signature checking.
  The actual check scope is defined by the release entry point and project configuration.
- Public APIs must be annotated.
- Code prone to type-related errors, hard-to-understand code, and code that is already stable from a
  type perspective must be annotated.

```
from typing import Self

class BaseClass:
    @classmethod
    def create(cls) -> Self:
        ...

    def difference(self, other: Self) -> float:
        ...
```


#### 3.18.2 Line Breaking

Follow existing indentation rules. When annotations make a function signature one parameter per
line, the return type must be on its own line, and a comma must follow the last parameter. When
everything fits on one line, put it on one line.

```
def my_method(self, first_var: int) -> int:
    ...
```


```
def my_method(
        self,
        first_var: int,
        second_var: Foo,
        third_var: Bar | None,
) -> int:
    ...
```


Break between variables; do not break between a variable name and its type annotation. When the
function name, last parameter, and return type together are too long, indent 4 spaces on a new line.
When breaking, each parameter and the return type must each be on its own line, and the closing
bracket must align with `def`. The return type may be on the same line as the last parameter. Do not
move the closing bracket to a new line aligned with the opening bracket.

```
def my_method(
        self,
        first_var: int,
        second_var: int) -> dict[OtherLongType, MyLongType]:
    ...
```


```
def my_method(
        self,
        other_arg: MyLongType | None,
) -> tuple[MyLongType1, MyLongType1]:
    ...
```


Do not break a type in the middle. Keep subtypes unbroken as much as possible. When a single name
and type are too long, use an alias for the type. As a last resort, break after the colon and indent
4 spaces. Do not split a type name after a dot onto the next line.

```
def my_function(
        long_variable_name:
                long_module_name.LongTypeName,
) -> None:
    ...
```


```
def my_method(
        self,
        first_var: tuple[list[MyLongType1],
                                          list[MyLongType2]],
        second_var: list[dict[
                MyLongType3, MyLongType4]],
) -> None:
    ...
```


#### 3.18.3 Forward Declarations

When using a class name not yet defined in the same module, use
`from __future__ import annotations` or represent the class name as a string.

```
from __future__ import annotations
from collections.abc import Sequence


class MyClass:
    def __init__(self, stack: Sequence[MyClass], item: OtherClass) -> None:
        self.stack = stack
        self.item = item


class OtherClass:
    ...
```

```
from collections.abc import Sequence


class MyClass:
    def __init__(self, stack: Sequence["MyClass"], item: "OtherClass") -> None:
        self.stack = stack
        self.item = item


class OtherClass:
    ...
```


#### 3.18.4 Default Values

Per PEP 8, spaces around `=` are required only for parameters that have both a type annotation and
a default value.

```
def func(a: int = 0) -> int:
    ...
```


#### 3.18.5 NoneType

If a parameter can be `None`, it must be declared. New Python 3.12 union types use `|`; legacy
`Optional` and `Union` are compatible with Python 3.12.

Use explicit `X | None`. Do not treat `a: str = None` as `a: str | None = None`. Do not write
`Union[None, str]` with `None` first.

```
def modern_or_union(a: str | int | None, b: str | None = None) -> str:
    ...
def union_optional(a: Union[str, int, None], b: Optional[str] = None) -> str:
    ...
```


#### 3.18.6 Type Aliases

Declaring aliases for complex types is allowed. Alias names must use CapWord. An alias used only
within its module must be `_Private`. Aliases must be annotated as `typing.TypeAlias`. Do not use
type aliases in place of a forbidden `from module import symbol`. Short module-internal aliases are
allowed to reduce line width, but aliases whose definition callers cannot see must not appear in
public function signatures.

```
from typing import TypeAlias

_LossAndGradient: TypeAlias = tuple[tf.Tensor, tf.Tensor]
ComplexTFMap: TypeAlias = Mapping[str, _LossAndGradient]
```

```
# Short aliases may cut line width inside a module, but keep this one out of public signatures;
# callers cannot see it.
_ShortName: TypeAlias = other_module.SignificantlyInconvenientlyLongName
```


#### 3.18.7 Ignoring Types

Use single-line mypy suppression only at boundaries that cannot be expressed with types or runtime
validation. Use `# type: ignore[error-code]` to limit to the actual diagnostic, and state the
rationale next to it. Whole-section disables and bare `ignore` mask unrelated diagnostics.

The current comment audit measures only `# type: ignore[no-any-return]` and `# type: ignore[arg-type]`
as functional code, when they meet the exact token and end-of-line position conditions. Other
directives accepted by mypy continue to be treated as ordinary comments. Same-line and adjacent
ordinary explanations must still follow the general rules. Eligibility and measurement are described
in the
[end-of-line type-check directive measurement ADR](../../../docs/decisions/0030-行尾类型检查指令计量.md).


#### 3.18.8 Annotating Variables

When the type of an internal variable is hard or impossible to infer, annotate it with an annotated
assignment: a colon and type between the variable name and value.

```
a: Foo = SomeUndecoratedFunction()
```


In Python 3.12, declare variables using modern annotation syntax. The old-style assignment type
comment `name = value  # type: T` is different syntax from the mypy diagnostic suppression in the
previous section.

#### 3.18.9 Tuples and Lists

A typed list may contain only objects of a single type. A typed tuple may have a single repeated
type (`tuple[int, ...]`) or a fixed number of elements of different types.

```
a: list[int] = [1, 2, 3]
b: tuple[int, ...] = (1, 2, 3)
c: tuple[int, str, float] = (1, "2", 3.5)
```


#### 3.18.10 Type Variables

Generics must use type variables such as `TypeVar` and `ParamSpec`. `TypeVar` may be constrained.
Use `AnyStr` when multiple annotations may be `bytes` or `str` and must all be the same type.

```
from typing import AnyStr
def check_length(x: AnyStr) -> AnyStr:
    if len(x) <= 42:
        return x
    raise ValueError()
```


```
AddableType = TypeVar("AddableType", int, float, str)
def add(a: AddableType, b: AddableType) -> AddableType:
    return a + b
```


```
from collections.abc import Callable
from typing import ParamSpec, TypeVar
_P = ParamSpec("_P")
_T = TypeVar("_T")
...
def next(l: list[_T]) -> _T:
    return l.pop()

def print_when_called(f: Callable[_P, _T]) -> Callable[_P, _T]:
    def inner(*args: _P.args, **kwargs: _P.kwargs) -> _T:
        print("Function was called")
        return f(*args, **kwargs)
    return inner
```


Type variables must have descriptive names unless both of the following hold: they are not
externally visible and they are unconstrained. When both hold, use short names such as `_T` and
`_P`. Constrained or bounded type variables must not use such short names, and must not omit the
leading underscore.

```
_T = TypeVar("_T")
_P = ParamSpec("_P")
AddableType = TypeVar("AddableType", int, float, str)
AnyFunction = TypeVar("AnyFunction", bound=Callable)
```


#### 3.18.11 String Types

Do not use `typing.Text` in new code. Use `str` for string or text data. Use `bytes` for binary
data. Use `AnyStr` when all string types in a function are always the same.

```
def deals_with_text_data(x: str) -> str:
    ...
def deals_with_binary_data(x: bytes) -> bytes:
    ...
```


#### 3.18.12 Imports for Type Annotations

For symbols from `typing` or `collections.abc` used to support static analysis and type checking,
import the symbol itself. Multiple concrete symbols from these two modules may be imported on one
line. Treat these names like keywords; do not define them in code. When they conflict with existing
names, use `import x as y`.

```
from typing import Any as AnyType
```


```
from collections.abc import Mapping, Sequence
from typing import Any, Generic, cast, TYPE_CHECKING
```


Function signatures must use abstract container types such as `collections.abc.Sequence`, not
concrete types like `list`, unless a concrete type is truly needed. When a concrete type is needed,
use built-in types such as `tuple`, not parameterized type aliases such as `typing.Tuple` or
`typing.List`.

```
from collections.abc import Sequence


def transform_coordinates(
    original: Sequence[tuple[float, float]],
) -> Sequence[tuple[float, float]]:
    return [(y, x) for x, y in original]
```


#### 3.18.13 Conditional Imports

Refactor code to allow top-level imports. Conditional imports are allowed only for extra imports
needed for type checking and that must be avoided at runtime. Such imports must be inside an
`if TYPE_CHECKING:` block, and:

- Types imported conditionally use string annotations or `from __future__ import annotations` to
  defer annotation evaluation. If the framework resolves annotations at runtime, arrange for the
  required real types to be available at evaluation time.
- Only entities used solely for type annotation, including aliases, may be defined here.
- The block must immediately follow all ordinary imports.
- No blank lines are allowed inside the type import list.
- Sort this list like an ordinary import list.

```
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    import sketch


def f(x: "sketch.Sketch") -> None:
    ...
```


#### 3.18.14 Circular Dependencies

First move shared types into a module both sides can import normally. Types needed only by static
checking can retain precise type information via `TYPE_CHECKING` imports as in the previous section.
When annotations must be resolved at runtime, ensure the target types are available in the resolving
scope.

```
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from example import some_mod


def my_method(var: "some_mod.SomeType") -> None:
    ...
```


#### 3.18.15 Generics

When annotating, specify type parameters for generic types. Do not omit parameters and let them be
assumed `Any`. Use `TypeVar` when the element type can be expressed with it. Explicit `Any` is
allowed only when there is no more specific parameter.

```
# A positive example spells out the object meaning or concrete type parameters so readers do not have to guess.
def get_names(employee_ids: Sequence[int]) -> Mapping[int, str]:
    ...
```

```
# A positive example spells out the object meaning or concrete type parameters so readers do not have to guess.
_T = TypeVar('_T')
def get_names(employee_ids: Sequence[_T]) -> Mapping[_T, str]:
    """Given employee IDs, return an ID-to-name mapping; the ID type comes from the caller's sequence.
    """
```


## 4. Conclusion

When modifying code, first look at the surrounding code and adopt its local style, as long as that
style does not violate this guide. Local style and choices not covered by this guide must be
consistent. Do not use consistency as a reason to keep old style and reject the new rules in this
guide.
