#![cfg_attr(target_arch = "wasm32", no_std)]
extern crate alloc;
use alloc::borrow::ToOwned;
use alloc::{
    boxed::Box,
    string::{String, ToString},
    vec,
    vec::Vec,
};

#[cfg(target_arch = "wasm32")]
mod wasm {
    use core::{
        alloc::{GlobalAlloc, Layout},
        arch::wasm32::{memory_grow, memory_size, unreachable},
        ptr::null_mut,
    };

    #[panic_handler]
    fn panic(_: &core::panic::PanicInfo) -> ! {
        unreachable()
    }

    // One synchronous, import-free call owns all allocations. The next input
    // invalidates both the source and result of the previous call.
    struct Arena;
    #[global_allocator]
    static ARENA: Arena = Arena;
    static mut NEXT: usize = 0;
    extern "C" {
        static __heap_base: u8;
    }

    unsafe fn reserve(size: usize, align: usize) -> *mut u8 {
        let Some(aligned) = NEXT.checked_add(align - 1) else {
            return null_mut();
        };
        let start = aligned & !(align - 1);
        let Some(end) = start.checked_add(size) else {
            return null_mut();
        };
        let pages = end.div_ceil(65536);
        let current = memory_size::<0>();
        if pages > current && memory_grow::<0>(pages - current) == usize::MAX {
            return null_mut();
        }
        NEXT = end;
        start as *mut u8
    }

    // SAFETY: this module has no imports, threads, or live Rust values across
    // calls. reserve aligns and bounds-checks disjoint slices of linear memory.
    // The host reads the two output buffers before resetting the arena.
    unsafe impl GlobalAlloc for Arena {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            reserve(layout.size(), layout.align())
        }
        unsafe fn dealloc(&self, _ptr: *mut u8, _layout: Layout) {}
        unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
            if ptr as usize + layout.size() == NEXT && size >= layout.size() {
                if reserve(size - layout.size(), 1).is_null() {
                    return null_mut();
                }
                return ptr;
            }
            let dest = reserve(size, layout.align());
            if !dest.is_null() {
                core::ptr::copy_nonoverlapping(ptr, dest, size.min(layout.size()));
            }
            dest
        }
    }

    /// # Safety
    /// The caller must be finished reading any previous source and result.
    #[no_mangle]
    pub unsafe extern "C" fn grammar_parser_alloc(len: usize) -> *mut u8 {
        NEXT = (&raw const __heap_base) as usize;
        reserve(len, 1)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SourceSpan {
    pub start: usize,
    pub end: usize,
    pub line: usize,
    pub column: usize,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Diagnostic {
    pub code: &'static str,
    pub message: String,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ParseResult {
    pub grammar: Option<GrammarDocument>,
    pub diagnostics: Vec<Diagnostic>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GrammarDocument {
    pub name: Option<String>,
    pub declarations: Vec<Declaration>,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Declaration {
    Token(TokenDeclaration),
    Mode(ModeDeclaration),
    Layout(LayoutDeclaration),
    Export(NamedDeclaration),
    Import(ImportDeclaration),
    Module(NamedDeclaration),
    Extend(ExtensionDeclaration),
    Rule(RuleDeclaration),
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TokenDeclaration {
    pub kind: TokenDeclarationKind,
    pub name: String,
    pub pattern: TerminalPattern,
    pub priority: Option<u32>,
    pub channel: Option<String>,
    pub mode: Option<String>,
    pub transition: Option<ModeTransition>,
    pub span: SourceSpan,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TokenDeclarationKind {
    Token,
    Skip,
    Contextual,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ModeTransition {
    Push { mode: String, span: SourceSpan },
    Mode { mode: String, span: SourceSpan },
    Pop { span: SourceSpan },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ModeDeclaration {
    pub name: String,
    pub declarations: Vec<TokenDeclaration>,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LayoutDeclaration {
    pub name: String,
    pub expression: Expression,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NamedDeclaration {
    pub name: String,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ImportDeclaration {
    pub source: String,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExtensionDeclaration {
    pub target: String,
    pub expression: Expression,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RuleDeclaration {
    pub name: String,
    pub annotations: Vec<RuleAnnotation>,
    pub expression: Expression,
    pub span: SourceSpan,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RuleAnnotation {
    Sync {
        expression: Expression,
        span: SourceSpan,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum TerminalPattern {
    Regex { pattern: String, span: SourceSpan },
    Literal { value: String, span: SourceSpan },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Expression {
    Field {
        name: String,
        expression: Box<Expression>,
        span: SourceSpan,
    },
    Ref {
        name: String,
        span: SourceSpan,
    },
    Literal {
        value: String,
        span: SourceSpan,
    },
    Sequence {
        items: Vec<Expression>,
        span: SourceSpan,
    },
    Choice {
        options: Vec<Expression>,
        span: SourceSpan,
    },
    Optional {
        expression: Box<Expression>,
        span: SourceSpan,
    },
    Repeat {
        expression: Box<Expression>,
        span: SourceSpan,
    },
    Repeat1 {
        expression: Box<Expression>,
        span: SourceSpan,
    },
    Separated {
        item: Box<Expression>,
        separator: Box<Expression>,
        span: SourceSpan,
    },
    Constructor {
        expression: Box<Expression>,
        name: String,
        arguments: Vec<String>,
        span: SourceSpan,
    },
    ExpressionIsland {
        atom: Box<Expression>,
        operators: Vec<ExpressionOperator>,
        span: SourceSpan,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ExpressionOperator {
    pub kind: ExpressionOperatorKind,
    pub associativity: Option<Associativity>,
    pub precedence: u32,
    pub token: TerminalPattern,
    pub span: SourceSpan,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ExpressionOperatorKind {
    Infix,
    Prefix,
    Postfix,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Associativity {
    Left,
    Right,
    None,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum TokenKind {
    Identifier,
    Literal,
    Number,
    Regex,
    Symbol,
    Arrow,
    Eof,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Token<'a> {
    kind: TokenKind,
    text: &'a str,
    span: SourceSpan,
}

impl SourceSpan {
    fn through(self, end: usize) -> Self {
        Self { end, ..self }
    }
}

impl Token<'_> {
    fn literal(self) -> String {
        if !self.text.as_bytes().contains(&b'\\') {
            return self.text.into();
        }
        let mut value = String::with_capacity(self.text.len());
        let mut chars = self.text.chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                value.push(chars.next().unwrap_or(c));
            } else {
                value.push(c);
            }
        }
        value
    }

    fn is(&self, text: &str) -> bool {
        matches!(self.kind, TokenKind::Identifier | TokenKind::Symbol) && self.text == text
    }
}

struct Lexer<'a> {
    remaining: &'a str,
    offset: usize,
    line: usize,
    line_start: usize,
}

struct Parser<'a> {
    tokens: Vec<Token<'a>>,
    diagnostics: Vec<Diagnostic>,
    current: usize,
    group_depth: usize,
    postfix_depth: usize,
    nesting_error: bool,
}

pub fn parse_grammar(source: &str) -> ParseResult {
    let mut result = parse_source(source);
    // Native callers own each string. The Wasm reader assigns the same
    // inherited name in JS, so the wire format only needs explicit overrides.
    if let Some(grammar) = &mut result.grammar {
        for declaration in &mut grammar.declarations {
            if let Declaration::Mode(mode) = declaration {
                for token in &mut mode.declarations {
                    token.mode.get_or_insert_with(|| mode.name.clone());
                }
            }
        }
    }
    result
}

// The lexer and parser share one budget. Keep the span of the first
// omitted diagnostic so callers can distinguish truncation from an exact fit.
const SYNTAX_ERROR_LIMIT: usize = 1024;

fn parse_source(source: &str) -> ParseResult {
    let mut result = Lexer {
        remaining: source,
        offset: 0,
        line: 1,
        line_start: 0,
    }
    .lex()
    .parse();
    if let Some(extra) = result.diagnostics.get_mut(SYNTAX_ERROR_LIMIT) {
        extra.code = "GRAMMAR_DIAGNOSTIC_LIMIT_REACHED";
        extra.message = "Stopped after 1024 grammar syntax errors.".into();
        result.grammar = None;
    }
    result
}

impl<'a> Lexer<'a> {
    // All public offsets index JS strings. Track UTF-16 while consuming UTF-8 once.
    fn advance(&mut self) -> Option<char> {
        let c = self.remaining.chars().next()?;
        self.remaining = &self.remaining[c.len_utf8()..];
        self.offset += c.len_utf16();
        if c == '\n' || (c == '\r' && !self.remaining.starts_with('\n')) {
            self.line += 1;
            self.line_start = self.offset;
        }
        Some(c)
    }

    fn lex(mut self) -> Parser<'a> {
        let mut tokens = Vec::new();
        let mut diagnostics = Vec::new();
        loop {
            let start = SourceSpan {
                start: self.offset,
                end: self.offset,
                line: self.line,
                column: self.offset - self.line_start + 1,
            };
            let rest = self.remaining;
            if self.remaining.is_empty() || diagnostics.len() > SYNTAX_ERROR_LIMIT {
                tokens.push(Token {
                    kind: TokenKind::Eof,
                    text: "<eof>",
                    span: start,
                });
                break;
            }
            let c = self.advance().unwrap();
            if matches!(c, ' ' | '\t' | '\r' | '\n') {
                continue;
            }
            if c == '#' || (c == '/' && self.remaining.starts_with('/')) {
                while !self.remaining.is_empty() && !self.remaining.starts_with(['\r', '\n']) {
                    self.advance();
                }
                continue;
            }
            let mut error = None;
            let (kind, text) = match c {
                '-' if self.remaining.starts_with('>') => {
                    self.advance();
                    (TokenKind::Arrow, "->")
                }
                '"' => {
                    let content = self.remaining;
                    let value = loop {
                        let end = content.len() - self.remaining.len();
                        match self.advance() {
                            Some('"') => break &content[..end],
                            Some('\\') => {
                                self.advance();
                            }
                            Some(_) => (),
                            None => {
                                error = Some("Unterminated string literal.");
                                break content;
                            }
                        }
                    };
                    (TokenKind::Literal, value)
                }
                '/' => {
                    let pattern = self.remaining;
                    let mut escaped = false;
                    let mut in_class = false;
                    while !self.remaining.is_empty() && !self.remaining.starts_with(['\n', '\r']) {
                        if !escaped && !in_class && self.remaining.starts_with('/') {
                            break;
                        }
                        let ch = self.advance().unwrap();
                        if escaped {
                            escaped = false;
                        } else {
                            match ch {
                                '\\' => escaped = true,
                                '[' => in_class = true,
                                ']' => in_class = false,
                                _ => {}
                            }
                        }
                    }
                    let value = &pattern[..pattern.len() - self.remaining.len()];
                    if self.remaining.starts_with('/') {
                        self.advance();
                    } else {
                        error = Some("Unterminated regex literal.");
                    }
                    (TokenKind::Regex, value)
                }
                'a'..='z' | 'A'..='Z' | '_' | '0'..='9' => {
                    let numeric = c.is_ascii_digit();
                    while let Some(&next) = self.remaining.as_bytes().first() {
                        if !next.is_ascii_digit()
                            && (numeric || !(next.is_ascii_alphabetic() || next == b'_'))
                        {
                            break;
                        }
                        self.remaining = &self.remaining[1..];
                        self.offset += 1;
                    }
                    let kind = if numeric {
                        TokenKind::Number
                    } else {
                        TokenKind::Identifier
                    };
                    (kind, &rest[..rest.len() - self.remaining.len()])
                }
                '=' | ';' | '|' | '{' | '}' | '[' | ']' | '(' | ')' | '?' | '*' | '+' | '%'
                | ':' | ',' | '.' => (TokenKind::Symbol, &rest[..1]),
                _ => {
                    diagnostics.push(Diagnostic {
                        code: "GRAMMAR_PARSE_ERROR",
                        message: ["Unexpected character '", c.encode_utf8(&mut [0; 4]), "'."]
                            .concat(),
                        span: start.through(self.offset),
                    });
                    continue;
                }
            };
            let span = start.through(self.offset);
            tokens.push(Token { kind, text, span });
            if let Some(message) = error {
                diagnostics.push(Diagnostic {
                    code: "GRAMMAR_PARSE_ERROR",
                    message: message.into(),
                    span,
                });
            }
        }
        Parser {
            tokens,
            diagnostics,
            current: 0,
            group_depth: 0,
            postfix_depth: 0,
            nesting_error: false,
        }
    }
}

#[cfg(target_arch = "wasm32")]
/// # Safety
/// `ptr` must hold `len` initialized bytes from the last grammar_parser_alloc.
#[no_mangle]
pub unsafe extern "C" fn grammar_parser_parse(ptr: *const u8, len: usize) -> u64 {
    if ptr.is_null() {
        return encode_result(invalid_utf8_result());
    }
    let bytes = core::slice::from_raw_parts(ptr, len);
    let source = match core::str::from_utf8(bytes) {
        Ok(value) => value,
        Err(_) => return encode_result(invalid_utf8_result()),
    };
    encode_result(parse_source(source))
}

impl<'a> Parser<'a> {
    fn parse(mut self) -> ParseResult {
        let start = self.peek().span;
        let mut name = None;
        if self.match_text("grammar") {
            if let Some(token) = self.expect_kind(TokenKind::Identifier, "Expected grammar name.") {
                name = Some(token.text.into());
            }
        }

        let mut declarations = Vec::new();
        while !self.check_kind(TokenKind::Eof) {
            let before = self.current;
            if let Some(declaration) = self.parse_declaration() {
                declarations.push(declaration);
            } else {
                self.synchronize_top_level();
            }
            if self.current == before {
                self.advance();
            }
        }

        let end = self.peek().span.end;
        ParseResult {
            grammar: Some(GrammarDocument {
                name,
                declarations,
                span: start.through(end),
            }),
            diagnostics: self.diagnostics,
        }
    }

    fn parse_declaration(&mut self) -> Option<Declaration> {
        if self.check_text("token") || self.check_text("skip") || self.check_text("contextual") {
            return self.parse_token_declaration().map(Declaration::Token);
        }
        if self.check_text("mode") && self.next_starts_mode_declaration() {
            return self.parse_mode_declaration().map(Declaration::Mode);
        }
        if self.check_text("layout") && self.next_starts_named_declaration() {
            return self.parse_layout_declaration().map(Declaration::Layout);
        }
        if self.check_text("export") {
            return self
                .parse_named_declaration("Expected exported name.")
                .map(Declaration::Export);
        }
        if self.check_text("import") {
            return self.parse_import_declaration().map(Declaration::Import);
        }
        if self.check_text("module") && self.next_starts_named_declaration() {
            return self
                .parse_named_declaration("Expected module name.")
                .map(Declaration::Module);
        }
        if self.check_text("extend") && self.next_starts_named_declaration() {
            return self.parse_extension_declaration().map(Declaration::Extend);
        }
        if self.check_kind(TokenKind::Identifier) {
            return self.parse_rule().map(Declaration::Rule);
        }

        self.report_here("Expected grammar declaration.");
        None
    }

    fn parse_token_declaration(&mut self) -> Option<TokenDeclaration> {
        let kind_token = self.advance();
        let name_token = self.expect_kind(TokenKind::Identifier, "Expected token name.");
        let mut priority = None;
        let mut channel = None;
        let mut mode = None;
        let mut transition = None;

        if self.match_text("priority") {
            let priority_token = self.expect_kind(TokenKind::Number, "Expected priority value.");
            if let Some(token) = priority_token {
                let parsed = token.text.parse::<u32>().ok();
                if parsed.is_none() {
                    self.report_at(token.span, "Invalid priority value.");
                }
                priority = parsed;
            }
        }

        if self.match_text("channel") {
            if let Some(channel_token) =
                self.expect_kind(TokenKind::Identifier, "Expected channel name.")
            {
                channel = Some(channel_token.text.into());
            }
        }

        if self.match_text("in") {
            if let Some(mode_token) =
                self.expect_kind(TokenKind::Identifier, "Expected lexer mode name.")
            {
                mode = Some(mode_token.text.into());
            }
        }

        if self.check_text("push") || self.check_text("mode") || self.check_text("pop") {
            transition = self.parse_mode_transition();
        }

        self.expect_text("=")?;
        let pattern = self.parse_terminal_pattern("Expected token pattern.");
        let semicolon = self.expect_text(";");

        let kind = if kind_token.text == "token" {
            TokenDeclarationKind::Token
        } else if kind_token.text == "skip" {
            TokenDeclarationKind::Skip
        } else {
            TokenDeclarationKind::Contextual
        };

        let name = name_token?.text.into();
        let pattern = pattern?;
        let semicolon = semicolon?;
        Some(TokenDeclaration {
            kind,
            name,
            pattern,
            priority,
            channel,
            mode,
            transition,
            span: kind_token.span.through(semicolon.span.end),
        })
    }

    fn parse_mode_declaration(&mut self) -> Option<ModeDeclaration> {
        let mode_token = self.advance();
        let name = self
            .expect_kind(TokenKind::Identifier, "Expected lexer mode name.")?
            .text
            .to_owned();

        self.expect_text("{")?;
        let mut declarations = Vec::new();
        while !self.check_text("}") && !self.check_kind(TokenKind::Eof) {
            if self.check_text("token") || self.check_text("skip") || self.check_text("contextual")
            {
                if let Some(declaration) = self.parse_token_declaration() {
                    declarations.push(declaration);
                } else {
                    self.synchronize_top_level();
                }
            } else {
                self.report_here("Expected terminal declaration in lexer mode.");
                self.synchronize_mode_declaration();
            }
        }
        let close = self.expect_text("}")?;

        Some(ModeDeclaration {
            name,
            declarations,
            span: mode_token.span.through(close.span.end),
        })
    }

    fn parse_layout_declaration(&mut self) -> Option<LayoutDeclaration> {
        let layout_token = self.advance();
        let name = self
            .expect_kind(TokenKind::Identifier, "Expected layout name.")?
            .text
            .to_owned();

        self.expect_text("=")?;
        let expression = self.parse_choice();
        let semicolon = self.expect_text(";");

        Some(LayoutDeclaration {
            name,
            expression: expression?,
            span: layout_token.span.through(semicolon?.span.end),
        })
    }

    fn parse_named_declaration(&mut self, message: &str) -> Option<NamedDeclaration> {
        let start = self.advance().span;
        let mut declaration = self.parse_qualified_name(message)?;
        declaration.span = start.through(declaration.span.end);
        Some(declaration)
    }

    fn parse_import_declaration(&mut self) -> Option<ImportDeclaration> {
        let import_token = self.advance();
        let mut source = None;
        if self.check_kind(TokenKind::Literal) {
            let token = self.advance();
            source = Some(token.literal());
        } else if self.check_kind(TokenKind::Identifier) {
            source = self
                .parse_qualified_name("Expected imported module name.")
                .map(|import| import.name);
        } else {
            self.report_here("Expected imported module name.");
        }
        let semicolon = self.expect_text(";");

        Some(ImportDeclaration {
            source: source?,
            span: import_token.span.through(semicolon?.span.end),
        })
    }

    fn parse_extension_declaration(&mut self) -> Option<ExtensionDeclaration> {
        let extend_token = self.advance();
        let target = self.parse_qualified_name("Expected extension target.")?;

        self.expect_text("=")?;
        let expression = self.parse_choice();
        let semicolon = self.expect_text(";");

        Some(ExtensionDeclaration {
            target: target.name,
            expression: expression?,
            span: extend_token.span.through(semicolon?.span.end),
        })
    }

    fn parse_mode_transition(&mut self) -> Option<ModeTransition> {
        let transition_token = self.advance();
        if transition_token.text == "pop" {
            return Some(ModeTransition::Pop {
                span: transition_token.span,
            });
        }
        if transition_token.text == "push" || transition_token.text == "mode" {
            let mode_token =
                self.expect_kind(TokenKind::Identifier, "Expected lexer mode name.")?;
            let span = transition_token.span.through(mode_token.span.end);
            if transition_token.text == "push" {
                return Some(ModeTransition::Push {
                    mode: mode_token.text.into(),
                    span,
                });
            }
            return Some(ModeTransition::Mode {
                mode: mode_token.text.into(),
                span,
            });
        }
        self.report_at(transition_token.span, "Expected lexer mode transition.");
        None
    }

    fn parse_qualified_name(&mut self, message: &str) -> Option<NamedDeclaration> {
        let first = self.expect_kind(TokenKind::Identifier, message)?;
        let mut text = first.text.to_owned();
        let mut end = first.span.end;
        while self.match_text(".") {
            let part = self.expect_kind(TokenKind::Identifier, "Expected name after '.'.")?;
            text.push('.');
            text.push_str(part.text);
            end = part.span.end;
        }
        Some(NamedDeclaration {
            name: text,
            span: first.span.through(end),
        })
    }

    fn parse_rule(&mut self) -> Option<RuleDeclaration> {
        let name_token = self.advance();
        let mut annotations = Vec::new();
        if self.check_text("sync") {
            let sync_token = self.advance();
            self.expect_text("=")?;
            let expression = self.parse_choice()?;
            let semicolon = self.expect_text(";")?;
            annotations.push(RuleAnnotation::Sync {
                expression,
                span: sync_token.span.through(semicolon.span.end),
            });
            let empty_span = SourceSpan {
                start: name_token.span.end,
                column: name_token.span.column + name_token.span.end - name_token.span.start,
                ..name_token.span
            };
            return Some(RuleDeclaration {
                name: name_token.text.into(),
                annotations,
                expression: Expression::Sequence {
                    items: Vec::new(),
                    span: empty_span,
                },
                span: name_token.span.through(semicolon.span.end),
            });
        }

        self.expect_text("=")?;
        let expression = self.parse_rule_expression();
        let mut semicolon = None;
        if matches!(&expression, Some(Expression::ExpressionIsland { .. })) {
            if self.check_text(";") {
                semicolon = Some(self.advance());
            }
        } else {
            semicolon = self.expect_text(";");
        }
        let expression = expression?;
        let mut end = expression_span(&expression).end;
        if let Some(token) = semicolon {
            end = token.span.end;
        }
        Some(RuleDeclaration {
            name: name_token.text.into(),
            annotations,
            expression,
            span: name_token.span.through(end),
        })
    }

    fn parse_rule_expression(&mut self) -> Option<Expression> {
        if self.rule_starts_expression_island() {
            let atom = self.parse_field()?;
            return self.parse_expression_island(atom);
        }
        let first = self.parse_choice()?;
        if self.check_text("{") && self.next_starts_expression_operator() {
            return self.parse_expression_island(first);
        }
        Some(first)
    }

    fn parse_expression_island(&mut self, atom: Expression) -> Option<Expression> {
        self.expect_text("{");
        let mut operators = Vec::new();
        while !self.check_text("}") && !self.check_kind(TokenKind::Eof) {
            if let Some(operator) = self.parse_expression_operator() {
                operators.push(operator);
            } else {
                self.advance();
            }
        }
        let close = self.expect_text("}")?;
        let span = expression_span(&atom).through(close.span.end);
        Some(Expression::ExpressionIsland {
            atom: Box::new(atom),
            operators,
            span,
        })
    }

    fn parse_expression_operator(&mut self) -> Option<ExpressionOperator> {
        let kind_token = self.expect_one_of_text(
            &["infix", "prefix", "postfix"],
            "Expected expression operator kind.",
        )?;
        let mut associativity = None;
        if kind_token.text == "infix" {
            let assoc_token =
                self.expect_one_of_text(&["left", "right", "none"], "Expected associativity.")?;
            associativity = Some(if assoc_token.text == "left" {
                Associativity::Left
            } else if assoc_token.text == "right" {
                Associativity::Right
            } else {
                Associativity::None
            });
        }
        let precedence_token = self.expect_kind(TokenKind::Number, "Expected precedence.");
        let token = self.parse_terminal_pattern("Expected expression operator token.");
        let precedence_token = precedence_token?;
        let token = token?;
        let Ok(precedence) = precedence_token.text.parse::<u32>() else {
            self.report_at(precedence_token.span, "Invalid expression precedence.");
            return None;
        };
        let kind = if kind_token.text == "infix" {
            ExpressionOperatorKind::Infix
        } else if kind_token.text == "prefix" {
            ExpressionOperatorKind::Prefix
        } else {
            ExpressionOperatorKind::Postfix
        };
        let span = kind_token.span.through(terminal_pattern_span(&token).end);
        Some(ExpressionOperator {
            kind,
            associativity,
            precedence,
            token,
            span,
        })
    }

    fn parse_choice(&mut self) -> Option<Expression> {
        let first = self.parse_sequence()?;
        if !self.check_text("|") {
            return Some(first);
        }
        let mut options = vec![first];
        while self.match_text("|") {
            if let Some(next) = self.parse_sequence() {
                options.push(next);
            } else {
                self.report_here("Expected expression after '|'.");
            }
        }
        if options.len() == 1 {
            return Some(options.remove(0));
        }
        let span = expression_span_between(&options[0], &options[options.len() - 1]);
        Some(Expression::Choice { options, span })
    }

    fn parse_sequence(&mut self) -> Option<Expression> {
        let mut next = || {
            if self.is_expression_start() {
                self.parse_field()
            } else {
                None
            }
        };
        let Some(mut expression) = next() else {
            self.report_here("Expected expression.");
            return None;
        };
        let mut items = Vec::new();
        while let Some(field) = next() {
            items.push(expression);
            expression = field;
        }
        if let Some(first) = items.first() {
            let span = expression_span_between(first, &expression);
            items.push(expression);
            expression = Expression::Sequence { items, span };
        }
        if self.check_kind(TokenKind::Arrow) {
            let arrow = self.advance();
            if let Some((name, arguments, span)) = self.parse_constructor(arrow.span) {
                return Some(Expression::Constructor {
                    expression: Box::new(expression),
                    name,
                    arguments,
                    span,
                });
            }
        }
        Some(expression)
    }

    fn parse_field(&mut self) -> Option<Expression> {
        if self.check_kind(TokenKind::Identifier) && self.check_next_text(":") {
            let name = self.advance();
            self.expect_text(":");
            let expression = self.parse_separator()?;
            let span = name.span.through(expression_span(&expression).end);
            return Some(Expression::Field {
                name: name.text.into(),
                expression: Box::new(expression),
                span,
            });
        }
        self.parse_separator()
    }

    fn parse_separator(&mut self) -> Option<Expression> {
        let item = self.parse_postfix()?;
        if !self.match_text("%") {
            return Some(item);
        }
        let separator = self.parse_postfix()?;
        let span = expression_span_between(&item, &separator);
        Some(Expression::Separated {
            item: Box::new(item),
            separator: Box::new(separator),
            span,
        })
    }

    fn parse_postfix(&mut self) -> Option<Expression> {
        // Siblings are independent. Postfix operators outside a group wrap its
        // deepest branch and must count against the same nesting limit.
        let sibling_depth = core::mem::take(&mut self.postfix_depth);
        let Some(mut inner) = self.parse_primary() else {
            self.postfix_depth = sibling_depth;
            return None;
        };
        while self.check_text("?") || self.check_text("*") || self.check_text("+") {
            self.postfix_depth += 1;
            if self.postfix_depth > 1024 {
                self.reject_nesting("Grammar postfix nesting exceeds 1024 levels.");
                return None;
            }
            let op = self.advance();
            let span = expression_span(&inner).through(op.span.end);
            let expression = Box::new(inner);
            inner = match op.text {
                "?" => Expression::Optional { expression, span },
                "*" => Expression::Repeat { expression, span },
                "+" => Expression::Repeat1 { expression, span },
                _ => unreachable!(),
            };
        }
        self.postfix_depth = self.postfix_depth.max(sibling_depth);
        Some(inner)
    }

    fn parse_primary(&mut self) -> Option<Expression> {
        if self.check_kind(TokenKind::Identifier) {
            let token = self.advance();
            return Some(Expression::Ref {
                name: token.text.into(),
                span: token.span,
            });
        }
        if self.check_kind(TokenKind::Literal) {
            let token = self.advance();
            return Some(Expression::Literal {
                value: token.literal(),
                span: token.span,
            });
        }
        let close = if self.check_text("(") {
            ")"
        } else if self.check_text("[") {
            "]"
        } else if self.check_text("{") {
            "}"
        } else {
            self.report_here("Expected expression.");
            return None;
        };
        if self.group_depth >= 256 {
            self.reject_nesting("Grammar group nesting exceeds 256 levels.");
            return None;
        }
        let start = self.advance().span;
        self.group_depth += 1;
        let expression = self.parse_choice();
        self.group_depth -= 1;
        let span = start.through(self.expect_text(close)?.span.end);
        let expression = expression?;
        Some(match close {
            "]" => Expression::Optional {
                expression: Box::new(expression),
                span,
            },
            "}" => Expression::Repeat {
                expression: Box::new(expression),
                span,
            },
            _ => with_expression_span(expression, span),
        })
    }

    fn parse_constructor(
        &mut self,
        arrow: SourceSpan,
    ) -> Option<(String, Vec<String>, SourceSpan)> {
        let name = self.expect_kind(TokenKind::Identifier, "Expected constructor name.")?;
        self.expect_text("(")?;
        let mut arguments = Vec::new();
        if !self.check_text(")") {
            while !self.check_kind(TokenKind::Eof) {
                let arg =
                    self.expect_kind(TokenKind::Identifier, "Expected constructor argument.")?;
                arguments.push(arg.text.into());
                if !self.match_text(",") {
                    break;
                }
            }
        }
        let close = self.expect_text(")")?;
        Some((name.text.into(), arguments, arrow.through(close.span.end)))
    }

    fn parse_terminal_pattern(&mut self, message: &str) -> Option<TerminalPattern> {
        if self.check_kind(TokenKind::Regex) {
            let token = self.advance();
            return Some(TerminalPattern::Regex {
                pattern: token.text.into(),
                span: token.span,
            });
        }
        if self.check_kind(TokenKind::Literal) {
            let token = self.advance();
            return Some(TerminalPattern::Literal {
                value: token.literal(),
                span: token.span,
            });
        }
        self.report_here(message);
        None
    }

    fn next_starts_expression_operator(&self) -> bool {
        let next = self.tokens.get(self.current + 1);
        if let Some(token) = next {
            return token.is("infix") || token.is("prefix") || token.is("postfix");
        }
        false
    }

    fn next_starts_named_declaration(&self) -> bool {
        self.tokens
            .get(self.current + 1)
            .is_some_and(|t| t.kind == TokenKind::Identifier)
    }

    fn next_starts_mode_declaration(&self) -> bool {
        self.next_starts_named_declaration()
            && self.tokens.get(self.current + 2).is_some_and(|t| t.is("{"))
    }

    fn rule_starts_expression_island(&self) -> bool {
        if !self.is_expression_start() {
            return false;
        }
        let mut offset = 1;
        loop {
            let Some(token) = self.tokens.get(self.current + offset) else {
                return false;
            };
            if token.is("?") || token.is("*") || token.is("+") {
                offset += 1;
                continue;
            }
            if !token.is("{") {
                return false;
            }
            let Some(operator) = self.tokens.get(self.current + offset + 1) else {
                return false;
            };
            return operator.is("infix") || operator.is("prefix") || operator.is("postfix");
        }
    }

    fn is_expression_start(&self) -> bool {
        self.check_kind(TokenKind::Identifier)
            || self.check_kind(TokenKind::Literal)
            || self.check_text("(")
            || self.check_text("[")
            || self.check_text("{")
    }

    fn synchronize_top_level(&mut self) {
        while !self.check_kind(TokenKind::Eof) {
            if self.match_text(";") {
                return;
            }
            if self.check_text("token")
                || self.check_text("skip")
                || self.check_text("contextual")
                || self.check_text("mode")
                || self.check_text("layout")
                || self.check_text("export")
                || self.check_text("import")
                || self.check_text("module")
                || self.check_text("extend")
            {
                return;
            }
            if self.check_kind(TokenKind::Identifier) && self.check_next_text("=") {
                return;
            }
            if self.check_kind(TokenKind::Identifier) && self.check_next_text("sync") {
                return;
            }
            self.advance();
        }
    }

    fn synchronize_mode_declaration(&mut self) {
        while !self.check_kind(TokenKind::Eof) && !self.check_text("}") {
            if self.match_text(";") {
                return;
            }
            if self.check_text("token") || self.check_text("skip") || self.check_text("contextual")
            {
                return;
            }
            self.advance();
        }
    }

    fn expect_kind(&mut self, kind: TokenKind, message: &str) -> Option<Token<'a>> {
        if self.check_kind(kind) {
            return Some(self.advance());
        }
        self.report_here(message);
        None
    }

    fn expect_text(&mut self, text: &str) -> Option<Token<'a>> {
        if self.check_text(text) {
            return Some(self.advance());
        }
        self.report_here(&["Expected '", text, "'."].concat());
        None
    }

    fn expect_one_of_text(&mut self, texts: &[&str], message: &str) -> Option<Token<'a>> {
        for text in texts {
            if self.check_text(text) {
                return Some(self.advance());
            }
        }
        self.report_here(message);
        None
    }

    fn match_text(&mut self, text: &str) -> bool {
        if !self.check_text(text) {
            return false;
        }
        self.current += 1;
        true
    }

    fn check_kind(&self, kind: TokenKind) -> bool {
        self.peek().kind == kind
    }

    fn check_text(&self, text: &str) -> bool {
        self.peek().is(text)
    }

    fn check_next_text(&self, text: &str) -> bool {
        if let Some(next) = self.tokens.get(self.current + 1) {
            return next.is(text);
        }
        false
    }

    fn advance(&mut self) -> Token<'a> {
        let token = self.tokens[self.current];
        if token.kind != TokenKind::Eof {
            self.current += 1;
        }
        token
    }

    fn peek(&self) -> &Token<'a> {
        &self.tokens[self.current]
    }

    fn reject_nesting(&mut self, message: &str) {
        self.report_here(message);
        self.nesting_error = true;
        self.current = self.tokens.len() - 1;
    }

    fn report_here(&mut self, message: &str) {
        self.report_at(self.peek().span, message);
    }

    fn report_at(&mut self, span: SourceSpan, message: &str) {
        if self.nesting_error || self.diagnostics.len() > SYNTAX_ERROR_LIMIT {
            return;
        }
        self.diagnostics.push(Diagnostic {
            code: "GRAMMAR_PARSE_ERROR",
            message: message.to_string(),
            span,
        });
        if self.diagnostics.len() > SYNTAX_ERROR_LIMIT {
            self.current = self.tokens.len() - 1;
        }
    }
}

fn with_expression_span(mut expression: Expression, outer: SourceSpan) -> Expression {
    match &mut expression {
        Expression::Field { span, .. }
        | Expression::Ref { span, .. }
        | Expression::Literal { span, .. }
        | Expression::Sequence { span, .. }
        | Expression::Choice { span, .. }
        | Expression::Optional { span, .. }
        | Expression::Repeat { span, .. }
        | Expression::Repeat1 { span, .. }
        | Expression::Separated { span, .. }
        | Expression::Constructor { span, .. }
        | Expression::ExpressionIsland { span, .. } => *span = outer,
    }
    expression
}

fn expression_span_between(left: &Expression, right: &Expression) -> SourceSpan {
    expression_span(left).through(expression_span(right).end)
}

fn expression_span(expression: &Expression) -> SourceSpan {
    match expression {
        Expression::Field { span, .. } => *span,
        Expression::Ref { span, .. } => *span,
        Expression::Literal { span, .. } => *span,
        Expression::Sequence { span, .. } => *span,
        Expression::Choice { span, .. } => *span,
        Expression::Optional { span, .. } => *span,
        Expression::Repeat { span, .. } => *span,
        Expression::Repeat1 { span, .. } => *span,
        Expression::Separated { span, .. } => *span,
        Expression::Constructor { span, .. } => *span,
        Expression::ExpressionIsland { span, .. } => *span,
    }
}

fn terminal_pattern_span(pattern: &TerminalPattern) -> SourceSpan {
    match pattern {
        TerminalPattern::Regex { span, .. } => *span,
        TerminalPattern::Literal { span, .. } => *span,
    }
}

#[cfg(target_arch = "wasm32")]
mod wire {
    use super::*;

    // Private bridge to src/grammar.ts. The first two words locate the UTF-8
    // pool. Each text field stores its end offset in JS UTF-16 units.
    #[derive(Default)]
    struct Encoder {
        words: Vec<u32>,
        text: String,
        units: u32,
    }

    impl Encoder {
        fn string(&mut self, text: &str) {
            self.text.push_str(text);
            self.units += text.encode_utf16().count() as u32;
            self.words.push(self.units);
        }

        fn span(&mut self, span: SourceSpan) {
            self.words.push(span.start as u32);
            self.words.push(span.end as u32);
            self.words.push(span.line as u32);
            self.words.push(span.column as u32);
        }

        fn pattern(&mut self, pattern: &TerminalPattern) {
            match pattern {
                TerminalPattern::Regex { pattern, span } => {
                    self.words.push(0);
                    self.string(pattern);
                    self.span(*span);
                }
                TerminalPattern::Literal { value, span } => {
                    self.words.push(1);
                    self.string(value);
                    self.span(*span);
                }
            }
        }

        fn token(&mut self, token: &TokenDeclaration) {
            self.words.push(match token.kind {
                TokenDeclarationKind::Token => 0,
                TokenDeclarationKind::Skip => 1,
                TokenDeclarationKind::Contextual => 2,
            });
            self.string(&token.name);
            self.pattern(&token.pattern);
            self.words.push(
                u32::from(token.priority.is_some())
                    | (u32::from(token.channel.is_some()) << 1)
                    | (u32::from(token.mode.is_some()) << 2)
                    | (u32::from(token.transition.is_some()) << 3),
            );
            if let Some(priority) = token.priority {
                self.words.push(priority);
            }
            if let Some(channel) = &token.channel {
                self.string(channel);
            }
            if let Some(mode) = &token.mode {
                self.string(mode);
            }
            if let Some(transition) = &token.transition {
                match transition {
                    ModeTransition::Push { mode, span } => {
                        self.words.push(0);
                        self.string(mode);
                        self.span(*span);
                    }
                    ModeTransition::Mode { mode, span } => {
                        self.words.push(1);
                        self.string(mode);
                        self.span(*span);
                    }
                    ModeTransition::Pop { span } => {
                        self.words.push(2);
                        self.span(*span);
                    }
                }
            }
            self.span(token.span);
        }

        fn declaration(&mut self, declaration: &Declaration) {
            match declaration {
                Declaration::Token(token) => self.token(token),
                Declaration::Mode(mode) => {
                    self.words.push(3);
                    self.string(&mode.name);
                    self.words.push(mode.declarations.len() as u32);
                    for token in &mode.declarations {
                        self.token(token);
                    }
                    self.span(mode.span);
                }
                Declaration::Layout(layout) => {
                    self.words.push(4);
                    self.string(&layout.name);
                    self.expression(&layout.expression);
                    self.span(layout.span);
                }
                Declaration::Export(export) => {
                    self.words.push(5);
                    self.string(&export.name);
                    self.span(export.span);
                }
                Declaration::Import(import) => {
                    self.words.push(6);
                    self.string(&import.source);
                    self.span(import.span);
                }
                Declaration::Module(module) => {
                    self.words.push(7);
                    self.string(&module.name);
                    self.span(module.span);
                }
                Declaration::Extend(extend) => {
                    self.words.push(8);
                    self.string(&extend.target);
                    self.expression(&extend.expression);
                    self.span(extend.span);
                }
                Declaration::Rule(rule) => {
                    self.words.push(9);
                    self.string(&rule.name);
                    self.words.push(rule.annotations.len() as u32);
                    for RuleAnnotation::Sync { expression, span } in &rule.annotations {
                        self.expression(expression);
                        self.span(*span);
                    }
                    self.expression(&rule.expression);
                    self.span(rule.span);
                }
            }
        }

        fn expression(&mut self, expression: &Expression) {
            use Expression::*;
            match expression {
                Field {
                    name, expression, ..
                } => {
                    self.words.push(0);
                    self.string(name);
                    self.expression(expression);
                }
                Ref { name, .. } => {
                    self.words.push(1);
                    self.string(name);
                }
                Literal { value, .. } => {
                    self.words.push(2);
                    self.string(value);
                }
                Sequence { items, .. } => {
                    self.words.push(3);
                    self.expressions(items);
                }
                Choice { options, .. } => {
                    self.words.push(4);
                    self.expressions(options);
                }
                Optional { expression, .. } => {
                    self.words.push(5);
                    self.expression(expression);
                }
                Repeat { expression, .. } => {
                    self.words.push(6);
                    self.expression(expression);
                }
                Repeat1 { expression, .. } => {
                    self.words.push(7);
                    self.expression(expression);
                }
                Separated {
                    item, separator, ..
                } => {
                    self.words.push(8);
                    self.expression(item);
                    self.expression(separator);
                }
                Constructor {
                    expression,
                    name,
                    arguments,
                    ..
                } => {
                    self.words.push(9);
                    self.expression(expression);
                    self.string(name);
                    self.words.push(arguments.len() as u32);
                    for arg in arguments {
                        self.string(arg);
                    }
                }
                ExpressionIsland {
                    atom, operators, ..
                } => {
                    self.words.push(10);
                    self.expression(atom);
                    self.words.push(operators.len() as u32);
                    for op in operators {
                        self.words.push(match op.kind {
                            ExpressionOperatorKind::Infix => 0,
                            ExpressionOperatorKind::Prefix => 1,
                            ExpressionOperatorKind::Postfix => 2,
                        });
                        self.words.push(op.precedence);
                        self.pattern(&op.token);
                        self.words.push(match op.associativity {
                            None => 0,
                            Some(Associativity::Left) => 1,
                            Some(Associativity::Right) => 2,
                            Some(Associativity::None) => 3,
                        });
                        self.span(op.span);
                    }
                }
            }
            self.span(expression_span(expression));
        }

        fn expressions(&mut self, expressions: &[Expression]) {
            self.words.push(expressions.len() as u32);
            for item in expressions {
                self.expression(item);
            }
        }
    }

    pub(super) fn encode_result(result: ParseResult) -> u64 {
        let mut out = Encoder::default();
        out.words.push(0);
        out.words.push(0);
        out.words.push(u32::from(result.grammar.is_some()));
        if let Some(grammar) = result.grammar {
            out.words.push(u32::from(grammar.name.is_some()));
            if let Some(name) = grammar.name {
                out.string(&name);
            }
            out.words.push(grammar.declarations.len() as u32);
            for declaration in &grammar.declarations {
                out.declaration(declaration);
            }
            out.span(grammar.span);
        }
        out.words.push(result.diagnostics.len() as u32);
        for diagnostic in result.diagnostics {
            out.string(diagnostic.code);
            out.string(&diagnostic.message);
            out.span(diagnostic.span);
        }
        out.words[0] = out.text.as_ptr() as u32;
        out.words[1] = out.text.len() as u32;
        let len = (out.words.len() * 4) as u64;
        let ptr = out.words.as_ptr() as u64;
        core::mem::forget(out);
        (ptr << 32) | len
    }

    pub(super) fn invalid_utf8_result() -> ParseResult {
        ParseResult {
            grammar: None,
            diagnostics: vec![Diagnostic {
                code: "GRAMMAR_PARSE_ERROR",
                message: "Grammar source is not valid UTF-8.".to_string(),
                span: SourceSpan {
                    start: 0,
                    end: 0,
                    line: 1,
                    column: 1,
                },
            }],
        }
    }
}

#[cfg(target_arch = "wasm32")]
use wire::{encode_result, invalid_utf8_result};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_header_tokens_rules_and_constructors() {
        let result = parse_grammar(
            r#"
            grammar Tiny
            token IDENT priority 10 = /[A-Za-z_][A-Za-z0-9_]*/ ;
            skip WS = /[ \t\r\n]+/ ;
            module = item:IDENT -> Name(item) ;
            "#,
        );
        assert_eq!(result.diagnostics, Vec::new());
        let grammar = result.grammar.expect("expected grammar");
        assert_eq!(grammar.name.as_deref(), Some("Tiny"));
        assert_eq!(grammar.declarations.len(), 3);
        let token = match &grammar.declarations[0] {
            Declaration::Token(token) => token,
            _ => panic!("expected token"),
        };
        assert_eq!(token.priority, Some(10));
        let rule = match &grammar.declarations[2] {
            Declaration::Rule(rule) => rule,
            _ => panic!("expected rule"),
        };
        assert_eq!(rule.name, "module");
        match &rule.expression {
            Expression::Constructor {
                name, arguments, ..
            } => {
                assert_eq!(name, "Name");
                assert_eq!(arguments, &vec!["item".to_string()]);
            }
            _ => panic!("expected constructor"),
        }
    }

    #[test]
    fn parses_pratt_expression_island() {
        let result = parse_grammar(
            r#"
            grammar Expr
            token INT = /[0-9]+/ ;
            expr = INT {
              infix left 10 "+"
              prefix 20 "-"
            } ;
            "#,
        );
        assert_eq!(result.diagnostics, Vec::new());
        let grammar = result.grammar.expect("expected grammar");
        let rule = match &grammar.declarations[1] {
            Declaration::Rule(rule) => rule,
            _ => panic!("expected rule"),
        };
        match &rule.expression {
            Expression::ExpressionIsland { operators, .. } => {
                assert_eq!(operators.len(), 2);
                assert_eq!(operators[0].associativity, Some(Associativity::Left));
            }
            _ => panic!("expected expression island"),
        }
    }

    #[test]
    fn tokens_inherit_modes_unless_overridden() {
        let result = parse_grammar("mode A { token X = /x/; skip Y in B = /y/; }");
        assert!(result.diagnostics.is_empty());
        let grammar = result.grammar.unwrap();
        let Declaration::Mode(mode) = &grammar.declarations[0] else {
            panic!("expected mode")
        };
        assert_eq!(mode.declarations[0].mode.as_deref(), Some("A"));
        assert_eq!(mode.declarations[1].mode.as_deref(), Some("B"));
    }

    #[test]
    fn reports_syntax_diagnostics() {
        let result = parse_grammar("token = /unterminated");
        assert!(!result.diagnostics.is_empty());
        assert_eq!(result.diagnostics[0].code, "GRAMMAR_PARSE_ERROR");
    }
}
