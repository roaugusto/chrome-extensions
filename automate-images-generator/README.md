# Image Prompt Queue

Extensao Chrome em `side panel` para:

- importar um arquivo `.txt`
- interpretar `1 prompt por linha`
- exibir a fila de imagens no painel lateral
- colar o prompt no campo do ChatGPT
- automatizar o envio do prompt atual ou da fila
- baixar automaticamente a primeira imagem gerada
- separar os itens em duas abas: `Pendentes` e `OK`
- mover automaticamente o item para `OK` ao concluir

O fluxo automatico cobre apenas prompts de texto. Uploads, edicao de imagem e outros fluxos do ChatGPT continuam fora da automacao.

## Como carregar no Chrome

1. Abra `chrome://extensions`
2. Ative `Modo do desenvolvedor`
3. Clique em `Carregar sem compactacao`
4. Selecione esta pasta:

```text
/Users/rodrigosantos/Documents/chrome-extensions/automate-images-generator
```

## Como usar

1. Abra o ChatGPT em `https://chatgpt.com/`
2. Clique no icone da extensao para abrir o `side panel`
3. Importe um arquivo `.txt` com um prompt por linha
4. Use a aba `Pendentes` para trabalhar os itens
5. Em cada item, clique em `Colar no ChatGPT`
6. Use `Anterior` e `Próximo` para navegar entre os itens
7. Para automatizar o item atual, clique em `Automatizar item atual`
8. Para processar a fila, clique em `Automatizar fila`
9. Se houver violacao, ajuste o prompt no painel e use `Retomar`
10. Se precisar interromper, clique em `Pausar`
11. O item concluido vai para a aba `OK`
12. Se precisar rever, use `Voltar para pendentes`

## Download automatico

Para o Chrome salvar sem abrir a janela do Finder pedindo confirmacao:

1. Abra `chrome://settings/downloads`
2. Desative `Perguntar onde salvar cada arquivo antes de fazer download`
3. Se quiser outra pasta, altere `Local do download` para a pasta desejada

Os arquivos baixados pela extensao usam a sequencia do item com dois digitos, como `01.png`, `02.png` e `36.png`.

## Estilizacao com Tailwind

1. Instale as dependencias:

```bash
npm install
```

2. Gere o CSS usado pela extensao:

```bash
npm run build
```

3. Durante desenvolvimento, use o modo watch:

```bash
npm run dev
```

O arquivo-fonte do Tailwind fica em `src/sidepanel.tailwind.css` e o CSS final gerado continua sendo `sidepanel.css`.
