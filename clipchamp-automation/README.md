# Clipchamp Automation

Extensao Chrome MV3 para o editor web do Clipchamp em `https://app.clipchamp.com/`.
Fora desse host, a extensao fica desabilitada.

## O que faz

- carrega um arquivo `sync` por seletor de arquivo;
- aceita linhas simples `image_01 | 16 | texto`;
- quando o arquivo tambem contem blocos `AUDIO:` e `IMAGES:`, considera apenas as linhas acima desses cabecalhos;
- valida os arquivos ja importados em `Minha midia`;
- mapeia `image_01` para arquivos como `01.png`, `01.jpg` e similares;
- limpa a faixa visual superior da timeline;
- monta novamente a sequencia visual inteira usando as duracoes do `sync`.

## Como carregar no Chrome

1. Abra `chrome://extensions`
2. Ative `Modo do desenvolvedor`
3. Clique em `Carregar sem compactacao`
4. Selecione:

```text
/Users/rodrigosantos/Documents/chrome-extensions/clipchamp-automation
```

## Fluxo de uso

1. Abra o projeto no Clipchamp
2. Garanta que as imagens ja estao em `Minha midia`
3. Abra o side panel da extensao
4. Selecione o arquivo `sync`
5. Clique em `Validar`
6. Corrija faltas ou duplicidades se houver
7. Clique em `Executar`

Se precisar zerar o estado carregado, use `Limpar sync`.

## Observacoes

- A extensao ignora timestamps do `sync` durante a execucao e usa apenas a duracao em segundos.
- A automacao preserva as faixas abaixo e tenta limpar apenas a faixa visual superior.
- A automacao depende de heuristicas do DOM atual do Clipchamp. Se a interface mudar, os seletores podem precisar de ajuste em `content.js`.

## Teste local

```bash
npm test
```
