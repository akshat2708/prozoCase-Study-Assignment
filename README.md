# Parcel Label OCR

A React web app that reads the AWB number, length, width, height and weight from parcel labels and sorter (dimensioner) images.

## Requirements

- Node.js 20.19+ or 22.12+
- npm (installed with Node.js)
- A modern browser
- Internet connection (Tesseract.js downloads its OCR engine and language data by default)

## Installation

### 1. Create the React project

```bash
npm create vite@latest parcel-ocr -- --template react
cd parcel-ocr
```

If the setup asks to install and start the project right away, choose **No**.

### 2. Install dependencies

```bash
npm install
npm install react react-dom
npm install tesseract.js
```


### 4. Run the app

```bash
npm run dev
```

| Option | How to use it |
|---|---|
| Single image | Click the upload box and select one image |
| Multiple images | Select several images, or drag and drop them onto the box |
| Camera | Click **Camera**, allow access, then click **Capture & scan** |

Reading starts automatically. Non-image files are skipped.


The image shows numbers without units. The app assumes millimetres and grams. To change this, edit `SORTER_DIM_UNIT` and `SORTER_WEIGHT_UNIT` in `ParRead.jsx`.

| Values are missing | Use a clearer, higher-resolution image or type the values in |
